import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { db, initDb } from "./src/db/index.ts";
import { products, customers, orders, orderItems, expenses, userStats } from "./src/db/schema.ts";
import { eq, desc, sql, and, gte, lte } from "drizzle-orm";

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // Initialize DB
  initDb();

  // --- API ROUTES ---

  // User Stats & Gamification
  app.get("/api/stats", async (req, res) => {
    const stats = await db.select().from(userStats).where(eq(userStats.id, 1)).get();
    res.json(stats);
  });

  app.patch("/api/stats/pin", async (req, res) => {
    const { pin } = req.body;
    if (!pin || pin.length !== 4) {
      return res.status(400).json({ message: "PIN must be 4 digits" });
    }
    const result = await db.update(userStats).set({ pin }).where(eq(userStats.id, 1)).returning().get();
    res.json(result);
  });

  // helper for xp
  const addXP = async (amount: number) => {
    const current = await db.select().from(userStats).where(eq(userStats.id, 1)).get();
    if (current) {
      const newXP = current.xp + amount;
      const newLevel = Math.floor(Math.sqrt(newXP / 100)) + 1;
      await db.update(userStats)
        .set({ xp: newXP, level: newLevel, lastActiveDate: new Date() })
        .where(eq(userStats.id, 1))
        .run();
    }
  };

  // Products
  app.get("/api/products", async (req, res) => {
    const allProducts = await db.select().from(products).where(eq(products.isActive, true)).all();
    res.json(allProducts);
  });

  app.post("/api/products", async (req, res) => {
    const result = await db.insert(products).values(req.body).returning().get();
    await addXP(10);
    res.json(result);
  });

  app.patch("/api/products/:id", async (req, res) => {
    const id = parseInt(req.params.id);
    const result = await db.update(products).set(req.body).where(eq(products.id, id)).returning().get();
    res.json(result);
  });

  // Customers
  app.get("/api/customers", async (req, res) => {
    const allCustomers = await db.select().from(customers).orderBy(desc(customers.createdAt)).all();
    res.json(allCustomers);
  });

  app.post("/api/customers", async (req, res) => {
    const result = await db.insert(customers).values(req.body).returning().get();
    await addXP(5);
    res.json(result);
  });

  // Orders
  app.get("/api/orders", async (req, res) => {
    const allOrders = await db.select().from(orders).orderBy(desc(orders.createdAt)).all();
    res.json(allOrders);
  });

  app.get("/api/orders/:id", async (req, res) => {
    const id = parseInt(req.params.id);
    const order = await db.select().from(orders).where(eq(orders.id, id)).get();
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, id)).all();
    res.json({ ...order, items });
  });

  app.post("/api/orders", async (req, res) => {
    const { customerId, items, notes } = req.body;
    
    // items: [{ productId, quantity }]
    let totalAmount = 0;
    let totalProfit = 0;

    // Start a transaction in your mind, or just do it one by one for SQLite simplicity
    const newOrder = await db.insert(orders).values({
      customerId,
      status: 'pending',
      notes,
      totalAmount: 0,
      profit: 0
    }).returning().get();

    for (const item of items) {
      const product = await db.select().from(products).where(eq(products.id, item.productId)).get();
      if (!product) continue;

      const itemTotal = product.price * item.quantity;
      const itemProfit = (product.price - product.cost) * item.quantity;
      
      totalAmount += itemTotal;
      totalProfit += itemProfit;

      await db.insert(orderItems).values({
        orderId: newOrder.id,
        productId: product.id,
        quantity: item.quantity,
        priceAtPurchase: product.price,
        costAtPurchase: product.cost
      }).run();

      // Deduct stock
      await db.update(products)
        .set({ stock: product.stock - item.quantity })
        .where(eq(products.id, product.id))
        .run();
    }

    const finalOrder = await db.update(orders)
      .set({ totalAmount, profit: totalProfit })
      .where(eq(orders.id, newOrder.id))
      .returning().get();

    if (customerId) {
      const customer = await db.select().from(customers).where(eq(customers.id, customerId)).get();
      if (customer) {
        await db.update(customers)
          .set({ totalSpent: (customer.totalSpent || 0) + totalAmount })
          .where(eq(customers.id, customerId))
          .run();
      }
    }

    await addXP(10);
    res.json(finalOrder);
  });

  app.patch("/api/orders/:id/status", async (req, res) => {
    const { status } = req.body;
    const id = parseInt(req.params.id);
    const result = await db.update(orders).set({ status, updatedAt: new Date() }).where(eq(orders.id, id)).returning().get();
    
    if (status === 'delivered') {
      await addXP(20);
    }
    res.json(result);
  });

  // Finances
  app.get("/api/finances", async (req, res) => {
    const totalRevenue = await db.select({ value: sql`SUM(total_amount)` }).from(orders).where(eq(orders.status, 'delivered')).get();
    const totalProfit = await db.select({ value: sql`SUM(profit)` }).from(orders).where(eq(orders.status, 'delivered')).get();
    const totalExpenses = await db.select({ value: sql`SUM(amount)` }).from(expenses).get();
    
    const revenue = Number(totalRevenue?.value) || 0;
    const profit = Number(totalProfit?.value) || 0;
    const expenseTotal = Number(totalExpenses?.value) || 0;
    
    res.json({
      revenue,
      profit,
      expenses: expenseTotal,
      net: profit - expenseTotal
    });
  });

  app.post("/api/expenses", async (req, res) => {
    const result = await db.insert(expenses).values(req.body).returning().get();
    res.json(result);
  });

  // --- VITE MIDDLEWARE ---

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
