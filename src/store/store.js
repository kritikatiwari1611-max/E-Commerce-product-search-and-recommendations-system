"use strict";
/**
 * Data store + service wiring.
 *
 * Backed by Supabase Cloud PostgreSQL (https://nzccgolsbffelzdxtkom.supabase.co).
 * Synchronizes cart, wishlist, orders, users, interactions, and events
 * directly to Supabase cloud tables.
 */
const { SearchService } = require("../search/searchService");
const { RecommendationService } = require("../recommend/recService");
const { annotateAiScores } = require("../catalog/productScore");
const { attachOffers } = require("../../scripts/generate-catalog");
const {
  openDatabase,
  createRepo,
  loadProducts,
  loadUsers,
  loadInteractions,
} = require("../db/database");
const { isSupabaseConfigured, getSupabaseClient, SUPABASE_URL } = require("../db/supabaseClient");
const { createSupabaseRepo } = require("../db/supabaseRepo");

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function buildCuratedLists(products, popularity) {
  const byCategory = new Map();
  for (const p of products) {
    if (!byCategory.has(p.category)) byCategory.set(p.category, []);
    byCategory.get(p.category).push(p);
  }

  const norm = (val, max) => (max > 0 ? val / max : 0);
  const lists = [];

  for (const [category, items] of byCategory) {
    const maxPop = Math.max(...items.map((p) => popularity.get(p.id) || 0), 1);
    const score = (p) => {
      const value = p.mrp > p.price ? (p.mrp - p.price) / p.mrp : 0;
      const ratingN = norm(p.rating || 0, 5);
      const popN = norm(popularity.get(p.id) || 0, maxPop);
      return 0.5 * ratingN + 0.3 * popN + 0.2 * value;
    };
    const ranked = items.slice().sort((a, b) => score(b) - score(a));
    const prices = items.map((p) => p.price).sort((a, b) => a - b);
    const median = prices[Math.floor(prices.length / 2)];

    const makeList = (suffix, title, filterFn) => {
      const subset = ranked.filter(filterFn).slice(0, 10);
      if (subset.length < 3) return;
      lists.push({
        id: "cl_" + slugify(category) + suffix,
        title,
        category,
        intro: `Top ${category.toLowerCase()} picks ranked by rating, popularity and value.`,
        generatedAt: new Date().toISOString(),
        items: subset.map((p, i) => ({
          rank: i + 1,
          product: p,
          score: Math.round(score(p) * 100 * 10) / 10,
        })),
      });
    };

    makeList("", `Best ${category} Picks`, () => true);
    makeList("-budget", `Best Budget ${category}`, (p) => p.price <= median);
    makeList("-premium", `Premium ${category}`, (p) => p.price > median);
  }
  return lists;
}

/** Wire repository mutations to automatically sync to Supabase Cloud */
function attachSupabaseSync(repo, sbRepoOverride = null) {
  let sbRepo = sbRepoOverride || null;
  if (!sbRepo) {
    if (!isSupabaseConfigured()) return repo;
    try {
      sbRepo = createSupabaseRepo(getSupabaseClient());
    } catch (err) {
      console.error("[supabase sync] client init failed:", err && err.message ? err.message : err);
      return repo;
    }
  }

  const syncRemote = (label, fn) => {
    Promise.resolve()
      .then(fn)
      .catch((err) => {
        console.error(`[supabase sync] ${label} failed:`, err && err.message ? err.message : err);
      });
  };

  const wrap = (section, method, label, remoteFn) => {
    const target = repo[section];
    const orig = target[method].bind(target);
    target[method] = (...args) => {
      const res = orig(...args);
      syncRemote(label, () => remoteFn(...args));
      return res;
    };
  };

  const wrapIfTruthy = (section, method, label, remoteFn) => {
    const target = repo[section];
    const orig = target[method].bind(target);
    target[method] = (...args) => {
      const res = orig(...args);
      if (res) syncRemote(label, () => remoteFn(...args));
      return res;
    };
  };

  wrap("products", "save", "products.save", (p) => sbRepo.products.save(p));
  wrap("products", "saveMany", "products.saveMany", (items) => sbRepo.products.saveMany(items));
  wrapIfTruthy("products", "remove", "products.remove", (id) => sbRepo.products.remove(id));

  wrap("cart", "add", "cart.add", (userId, productId, qty) => sbRepo.cart.add(userId, productId, qty));
  wrap("cart", "remove", "cart.remove", (userId, productId) => sbRepo.cart.remove(userId, productId));
  wrap("cart", "clear", "cart.clear", (userId) => sbRepo.cart.clear(userId));
  wrap("cart", "setQuantity", "cart.setQuantity", (userId, productId, qty) =>
    sbRepo.cart.setQuantity(userId, productId, qty)
  );

  wrap("wishlist", "add", "wishlist.add", (userId, productId) => sbRepo.wishlist.add(userId, productId));
  wrap("wishlist", "remove", "wishlist.remove", (userId, productId) => sbRepo.wishlist.remove(userId, productId));

  wrap("orders", "create", "orders.create", (order, items) => sbRepo.orders.create(order, items));
  wrapIfTruthy("orders", "updateStatus", "orders.updateStatus", (id, status) =>
    sbRepo.orders.updateStatus(id, status)
  );

  wrap("users", "insert", "users.insert", (user) => sbRepo.users.insert(user));
  wrap("events", "insert", "events.insert", (ev) => sbRepo.events.insert(ev));
  wrap("searchLogs", "insert", "searchLogs.insert", (log) => sbRepo.searchLogs.insert(log));
  wrap("searchHistory", "add", "searchHistory.add", (userId, query, total) =>
    sbRepo.searchHistory.add(userId, query, total)
  );

  const origInteractionsInsert = repo.interactions.insert.bind(repo.interactions);
  repo.interactions.insert = (ev) => {
    const record = ev && ev.id ? ev : { ...ev, id: `i_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` };
    const res = origInteractionsInsert(record);
    syncRemote("interactions.insert", () => sbRepo.interactions.insert(record));
    return res;
  };

  return repo;
}

/** Upsert hydrated Supabase rows into the local SQLite database. */
function upsertHydratedData(db, data) {
  const now = new Date().toISOString();
  const {
    products = [],
    users = [],
    orders = [],
    orderItems = [],
    cartItems = [],
    wishlistItems = [],
    interactions = [],
    searchHistory = [],
  } = data;

  const upsertProduct = db.prepare(
    `INSERT INTO products
      (id, title, brand, category, price, mrp, currency, rating, rating_count, data, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       brand = excluded.brand,
       category = excluded.category,
       price = excluded.price,
       mrp = excluded.mrp,
       currency = excluded.currency,
       rating = excluded.rating,
       rating_count = excluded.rating_count,
       data = excluded.data,
       updated_at = excluded.updated_at`
  );

  const deleteEmailConflict = db.prepare("DELETE FROM users WHERE lower(email) = lower(?) AND id != ?");
  const upsertUser = db.prepare(
    `INSERT INTO users
      (id, name, email, password_hash, role, cold_start, phone, profession, preferences, created_at, is_seed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       email = excluded.email,
       password_hash = excluded.password_hash,
       role = excluded.role,
       cold_start = excluded.cold_start,
       phone = excluded.phone,
       profession = excluded.profession,
       preferences = excluded.preferences,
       created_at = excluded.created_at,
       is_seed = excluded.is_seed`
  );

  const upsertOrder = db.prepare(
    `INSERT INTO orders (id, user_id, status, total, currency, item_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       user_id = excluded.user_id,
       status = excluded.status,
       total = excluded.total,
       currency = excluded.currency,
       item_count = excluded.item_count,
       created_at = excluded.created_at`
  );

  const upsertOrderItem = db.prepare(
    `INSERT INTO order_items (order_id, product_id, title, price, quantity)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(order_id, product_id) DO UPDATE SET
       title = excluded.title,
       price = excluded.price,
       quantity = excluded.quantity`
  );

  const upsertCartItem = db.prepare(
    `INSERT INTO cart_items (user_id, product_id, quantity, added_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, product_id) DO UPDATE SET
       quantity = excluded.quantity,
       added_at = excluded.added_at`
  );

  const upsertWishlistItem = db.prepare(
    `INSERT INTO wishlist_items (user_id, product_id, added_at)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id, product_id) DO UPDATE SET
       added_at = excluded.added_at`
  );

  const upsertInteraction = db.prepare(
    `INSERT INTO interactions (id, user_id, product_id, type, ts, session_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       user_id = excluded.user_id,
       product_id = excluded.product_id,
       type = excluded.type,
       ts = excluded.ts,
       session_id = excluded.session_id`
  );

  const upsertSearchHistoryWithId = db.prepare(
    `INSERT INTO search_history (id, user_id, query, total, ts)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       user_id = excluded.user_id,
       query = excluded.query,
       total = excluded.total,
       ts = excluded.ts`
  );
  const findSearchHistory = db.prepare(
    "SELECT 1 AS x FROM search_history WHERE user_id = ? AND query = ? AND coalesce(ts, '') = ?"
  );
  const insertSearchHistory = db.prepare(
    "INSERT INTO search_history (user_id, query, total, ts) VALUES (?, ?, ?, ?)"
  );

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const p of products) {
      if (!p || !p.id) continue;
      upsertProduct.run(
        p.id,
        String(p.title || ""),
        p.brand || null,
        p.category || null,
        p.price == null ? null : Number(p.price),
        p.mrp == null ? null : Number(p.mrp),
        p.currency || null,
        p.rating == null ? null : Number(p.rating),
        p.ratingCount == null ? null : Number(p.ratingCount),
        JSON.stringify(p),
        p.createdAt || now,
        p.updatedAt || now
      );
    }

    for (const u of users) {
      if (!u || !u.id) continue;
      if (u.email) deleteEmailConflict.run(u.email, u.id);
      const prefs =
        u.preferences == null
          ? null
          : typeof u.preferences === "string"
            ? u.preferences
            : JSON.stringify(u.preferences);
      upsertUser.run(
        u.id,
        String(u.name || ""),
        u.email || null,
        u.password_hash ?? u.passwordHash ?? null,
        u.role || "user",
        (u.cold_start ?? u.coldStart) ? 1 : 0,
        u.phone || null,
        u.profession || null,
        prefs,
        u.created_at ?? u.createdAt ?? now,
        (u.is_seed ?? u.isSeed) ? 1 : 0
      );
    }

    for (const o of orders) {
      if (!o || !o.id) continue;
      upsertOrder.run(
        o.id,
        o.user_id ?? o.userId,
        o.status || "pending",
        Number(o.total ?? 0),
        o.currency || "INR",
        Number(o.item_count ?? o.itemCount ?? 0),
        o.created_at ?? o.createdAt ?? now
      );
    }

    for (const it of orderItems) {
      const orderId = it && (it.order_id ?? it.orderId);
      const productId = it && (it.product_id ?? it.productId);
      if (!orderId || !productId) continue;
      upsertOrderItem.run(
        orderId,
        productId,
        it.title || null,
        it.price == null ? null : Number(it.price),
        Number(it.quantity ?? 1)
      );
    }

    for (const c of cartItems) {
      const userId = c && (c.user_id ?? c.userId);
      const productId = c && (c.product_id ?? c.productId);
      if (!userId || !productId) continue;
      upsertCartItem.run(userId, productId, Number(c.quantity ?? 1), c.added_at ?? c.addedAt ?? now);
    }

    for (const w of wishlistItems) {
      const userId = w && (w.user_id ?? w.userId);
      const productId = w && (w.product_id ?? w.productId);
      if (!userId || !productId) continue;
      upsertWishlistItem.run(userId, productId, w.added_at ?? w.addedAt ?? now);
    }

    for (const ev of interactions) {
      if (!ev || !ev.id) continue;
      upsertInteraction.run(
        ev.id,
        ev.user_id ?? ev.userId ?? null,
        ev.product_id ?? ev.productId ?? null,
        ev.type || null,
        ev.ts || null,
        ev.session_id ?? ev.sessionId ?? null
      );
    }

    for (const sh of searchHistory) {
      const userId = sh && (sh.user_id ?? sh.userId);
      if (!userId || sh.query == null) continue;
      const total = sh.total == null ? null : Number(sh.total);
      const ts = sh.ts || null;
      if (sh.id != null && Number.isFinite(Number(sh.id))) {
        upsertSearchHistoryWithId.run(Number(sh.id), userId, String(sh.query), total, ts);
      } else if (!findSearchHistory.get(userId, String(sh.query), ts || "")) {
        insertSearchHistory.run(userId, String(sh.query), total, ts);
      }
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function createStore(options = {}) {
  // Use memory DB if specified in tests, otherwise use default
  const db = options.db || openDatabase({ file: options.dbFile, seed: options.seed });
  let repo = createRepo(db);

  // Hook Supabase cloud sync
  if (options.syncSupabase !== false) {
    repo = attachSupabaseSync(repo, options.supabaseRepo || null);
  }

  let products = loadProducts(db);
  if (!products.every((p) => Array.isArray(p.offers))) {
    attachOffers(products);
    repo.products.saveMany(products);
  }
  annotateAiScores(products);
  const interactions = loadInteractions(db);
  const users = loadUsers(db);

  const search = new SearchService(products);
  const recs = new RecommendationService(products, interactions, users, search);
  const curatedLists = buildCuratedLists(products, recs.popularity);
  const curatedById = new Map(curatedLists.map((l) => [l.id, l]));

  const eventLog = [];
  const livePopularity = new Map();
  let eventCounter = 0;

  const rebuildIndexes = () => {
    store.search = new SearchService(store.products);
    store.recs = new RecommendationService(store.products, store.interactions, store.users, store.search);
    store.curatedLists = buildCuratedLists(store.products, store.recs.popularity);
    store.curatedById = new Map(store.curatedLists.map((l) => [l.id, l]));
  };

  const store = {
    db,
    repo,
    products,
    users,
    interactions,
    search,
    recs,
    curatedLists,
    curatedById,
    eventLog,
    livePopularity,
    isSupabase: isSupabaseConfigured(),
    supabaseUrl: SUPABASE_URL,

    recordEvent(ev) {
      const record = {
        id: "ev_" + ++eventCounter,
        userId: ev.userId || null,
        productId: ev.productId || null,
        type: ev.type || "view",
        ts: ev.ts || new Date().toISOString(),
        sessionId: ev.sessionId || null,
      };
      eventLog.push(record);
      repo.events.insert(record);
      if (record.productId) {
        livePopularity.set(record.productId, (livePopularity.get(record.productId) || 0) + 1);
      }
      return record;
    },

    recordSearch(query, total, clickedId) {
      repo.searchLogs.insert({ query, total, clickedId: clickedId || null });
    },

    reloadProducts() {
      store.products = repo.products.all();
      if (!store.products.every((p) => Array.isArray(p.offers))) attachOffers(store.products);
      annotateAiScores(store.products);
      rebuildIndexes();
    },

    async hydrateFromSupabase(hydrateOptions = {}) {
      if (options.syncSupabase === false) return { synced: false };

      const overrideRepo = hydrateOptions.supabaseRepo || options.supabaseRepo || null;
      const overrideClient = hydrateOptions.supabase || options.supabase || null;
      if (!overrideRepo && !overrideClient && !isSupabaseConfigured()) {
        return { synced: false };
      }

      const sbRepo = overrideRepo || createSupabaseRepo(overrideClient || getSupabaseClient());
      const readAll = (section, method) =>
        sbRepo[section] && typeof sbRepo[section][method] === "function"
          ? sbRepo[section][method]()
          : Promise.resolve([]);

      const [
        remoteProducts,
        remoteUsers,
        remoteOrders,
        remoteOrderItems,
        remoteCartItems,
        remoteWishlistItems,
        remoteInteractions,
        remoteSearchHistory,
      ] = await Promise.all([
        readAll("products", "all"),
        readAll("users", "all"),
        readAll("orders", "all"),
        readAll("orders", "allItems"),
        readAll("cart", "all"),
        readAll("wishlist", "all"),
        readAll("interactions", "all"),
        readAll("searchHistory", "all"),
      ]);

      upsertHydratedData(db, {
        products: remoteProducts,
        users: remoteUsers,
        orders: remoteOrders,
        orderItems: remoteOrderItems,
        cartItems: remoteCartItems,
        wishlistItems: remoteWishlistItems,
        interactions: remoteInteractions,
        searchHistory: remoteSearchHistory,
      });

      store.products = loadProducts(db);
      if (!store.products.every((p) => Array.isArray(p.offers))) {
        attachOffers(store.products);
        repo.products.saveMany(store.products);
      }
      annotateAiScores(store.products);
      store.users = loadUsers(db);
      store.interactions = loadInteractions(db);
      rebuildIndexes();

      return {
        synced: true,
        counts: {
          products: remoteProducts.length,
          users: remoteUsers.length,
          orders: remoteOrders.length,
          orderItems: remoteOrderItems.length,
          cartItems: remoteCartItems.length,
          wishlistItems: remoteWishlistItems.length,
          interactions: remoteInteractions.length,
          searchHistory: remoteSearchHistory.length,
        },
      };
    },

    addUser(user) {
      store.users.push(user);
      if (store.recs && store.recs.usersById) store.recs.usersById.set(user.id, user);
    },

    analytics() {
      return {
        searches: repo.searchLogs.count(),
        zeroResultSearches: repo.searchLogs.zeroResultCount(),
        topQueries: repo.searchLogs.topQueries(10).map((r) => ({ query: r.query, count: r.count })),
        events: repo.events.count(),
        catalogue: store.search.stats(),
        recommender: store.recs.stats(),
        database: isSupabaseConfigured() ? `Supabase Cloud (${SUPABASE_URL})` : "Local",
      };
    },
  };

  return store;
}

module.exports = { createStore, buildCuratedLists, slugify };
