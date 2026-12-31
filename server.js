const express = require('express');
const { Pool } = require('pg');
const { createClient } = require('redis');
const mongoose = require('mongoose');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const APP_VERSION = 'v1.4';

const POSTGRES_URI = process.env.POSTGRES_URI || 'postgres://admin:password@localhost:5432/expensedb';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const MONGO_URI = process.env.MONGO_URI || 'mongodb://admin:password@localhost:27017/auditlogs?authSource=admin';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 1. PostgreSQL Connection & Table Setup (Structured Ledger)
const pgPool = new Pool({ connectionString: POSTGRES_URI });

async function initPostgres(retries = 10) {
  while (retries > 0) {
    try {
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS expenses (
          id SERIAL PRIMARY KEY,
          title VARCHAR(150) NOT NULL,
          amount NUMERIC(10, 2) NOT NULL,
          payment_mode VARCHAR(10) NOT NULL CHECK (payment_mode IN ('CASH', 'ONLINE')),
          category VARCHAR(50) DEFAULT 'General',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
      console.log('Connected to PostgreSQL & verified expenses table');
      return;
    } catch (err) {
      retries--;
      console.log(`Waiting for PostgreSQL... (${retries} retries left)`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

// 2. Redis Connection (Fast Totals Cache)
const redisClient = createClient({ url: REDIS_URL });
redisClient.on('error', err => console.error('Redis Client Error:', err));
redisClient.connect().then(() => console.log('Connected to Redis')).catch(console.error);

// 3. MongoDB Connection & Schema (Flexible Audit Logs)
mongoose.connect(MONGO_URI)
  .then(() => console.log('Connected to MongoDB'))
  .catch(err => console.error('MongoDB connection error:', err));

const AuditLog = mongoose.model('AuditLog', new mongoose.Schema({
  event: String,
  details: Object,
  createdAt: { type: Date, default: Date.now }
}));

// Helper: Calculate true Cash vs Online totals from PostgreSQL & cache in Redis
async function syncTotalsToRedis() {
  const result = await pgPool.query(`
    SELECT
      COALESCE(SUM(CASE WHEN payment_mode = 'CASH' THEN amount ELSE 0 END), 0) AS cash_total,
      COALESCE(SUM(CASE WHEN payment_mode = 'ONLINE' THEN amount ELSE 0 END), 0) AS online_total
    FROM expenses;
  `);
  const totals = {
    cashTotal: parseFloat(result.rows[0].cash_total),
    onlineTotal: parseFloat(result.rows[0].online_total),
    grandTotal: parseFloat(result.rows[0].cash_total) + parseFloat(result.rows[0].online_total),
    syncedAt: new Date().toISOString()
  };
  await redisClient.set('spendpulse:totals', JSON.stringify(totals), { EX: 300 });
  return totals;
}

// Health Check Endpoint (Used by Jenkins & Checkmk — verifies all 3 DBs)
app.get('/api/health', async (req, res) => {
  let pgOk = false;
  let redisOk = false;
  const mongoOk = mongoose.connection.readyState === 1;

  try {
    await pgPool.query('SELECT 1');
    pgOk = true;
  } catch {}

  try {
    redisOk = (await redisClient.ping()) === 'PONG';
  } catch {}

  const allHealthy = pgOk && redisOk && mongoOk;
  res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? 'ok' : 'degraded',
    version: APP_VERSION,
    databases: { postgres: pgOk, redis: redisOk, mongo: mongoOk }
  });
});

// Get Cash vs Online Summary (Reads from Redis first, falls back to PostgreSQL)
app.get('/api/summary', async (req, res) => {
  const cached = await redisClient.get('spendpulse:totals');
  if (cached) {
    return res.json({ source: 'REDIS_CACHE', ...JSON.parse(cached) });
  }
  const fresh = await syncTotalsToRedis();
  res.json({ source: 'POSTGRES_DB', ...fresh });
});

// List Recent Expenses (PostgreSQL) & Audit Logs (MongoDB)
app.get('/api/expenses', async (req, res) => {
  const { rows } = await pgPool.query('SELECT * FROM expenses ORDER BY created_at DESC LIMIT 50');
  res.json(rows);
});

// Export All Expenses as CSV (PostgreSQL)
app.get('/api/expenses/export', async (req, res) => {
  try {
    const { rows } = await pgPool.query(
      'SELECT id, title, amount, payment_mode, category, created_at FROM expenses ORDER BY created_at DESC'
    );

    const headers = ['ID', 'Title', 'Amount (INR)', 'Payment Mode', 'Category', 'Created At'];
    const escapeCsv = (val) => {
      if (val === null || val === undefined) return '""';
      return `"${String(val).replace(/"/g, '""')}"`;
    };

    const csvRows = rows.map(r => [
      r.id,
      escapeCsv(r.title),
      r.amount,
      escapeCsv(r.payment_mode),
      escapeCsv(r.category),
      escapeCsv(new Date(r.created_at).toISOString())
    ].join(','));

    const csv = [headers.join(','), ...csvRows].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="spendpulse-expenses.csv"');
    res.status(200).send(csv);
  } catch (err) {
    console.error('CSV export error:', err);
    res.status(500).json({ error: 'Failed to export expenses' });
  }
});

app.get('/api/logs', async (req, res) => {
  const logs = await AuditLog.find().sort({ createdAt: -1 }).limit(50);
  res.json(logs);
});

// Add New Expense -> Insert into Postgres, Update Redis, Log in MongoDB
app.post('/api/expenses', async (req, res) => {
  const { title, amount, payment_mode, category } = req.body;
  if (!title || !amount || !['CASH', 'ONLINE'].includes(payment_mode)) {
    return res.status(400).json({ error: 'Valid title, amount, and payment_mode (CASH/ONLINE) required' });
  }

  const { rows } = await pgPool.query(
    'INSERT INTO expenses (title, amount, payment_mode, category) VALUES ($1, $2, $3, $4) RETURNING *',
    [title, parseFloat(amount), payment_mode, category || 'General']
  );

  const updatedTotals = await syncTotalsToRedis();
  await AuditLog.create({
    event: 'EXPENSE_ADDED',
    details: { id: rows[0].id, title, amount: parseFloat(amount), payment_mode, newGrandTotal: updatedTotals.grandTotal }
  });

  res.status(201).json(rows[0]);
});

// Delete Single Expense
app.delete('/api/expenses/:id', async (req, res) => {
  await pgPool.query('DELETE FROM expenses WHERE id = $1', [req.params.id]);
  await syncTotalsToRedis();
  await AuditLog.create({ event: 'EXPENSE_DELETED', details: { id: req.params.id } });
  res.status(204).end();
});
// 1. Update Existing Expense (PostgreSQL -> sync Redis -> log to MongoDB)
app.put('/api/expenses/:id', async (req, res) => {
  try {
    const { title, amount, payment_mode, category } = req.body;
    if (!title || !amount || !['CASH', 'ONLINE'].includes(payment_mode)) {
      return res.status(400).json({ error: 'Valid title, amount, and payment_mode (CASH/ONLINE) required' });
    }

    const { rows } = await pgPool.query(
      `UPDATE expenses
       SET title = $1, amount = $2, payment_mode = $3, category = $4
       WHERE id = $5
       RETURNING *`,
      [title.trim(), parseFloat(amount), payment_mode, category || 'General', req.params.id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    await syncTotalsToRedis();
    await AuditLog.create({ event: 'EXPENSE_UPDATED', details: { id: req.params.id, title: rows[0].title, amount: rows[0].amount } });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update expense' });
  }
});

// 2. Category Breakdown for Current Month (PostgreSQL)
app.get('/api/analytics/categories', async (req, res) => {
  try {
    const { rows } = await pgPool.query(`
      SELECT
        COALESCE(category, 'General') AS category,
        SUM(amount)::float AS total
      FROM expenses
      WHERE DATE_TRUNC('month', created_at) = DATE_TRUNC('month', CURRENT_DATE)
      GROUP BY COALESCE(category, 'General')
      ORDER BY total DESC;
    `);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch category breakdown' });
  }
});
// Purpose-Built Cron Endpoint: Reconcile PostgreSQL Ledger -> Redis Cache & Audit in MongoDB
app.post('/api/cron/reconcile', async (req, res) => {
  const totals = await syncTotalsToRedis();
  const cashPct = totals.grandTotal > 0 ? Math.round((totals.cashTotal / totals.grandTotal) * 100) : 0;
  const onlinePct = totals.grandTotal > 0 ? 100 - cashPct : 0;

  await AuditLog.create({
    event: 'CRON_LEDGER_RECONCILED',
    details: { ...totals, split: `${cashPct}% Cash / ${onlinePct}% Online` }
  });

  res.json({ reconciled: true, split: `${cashPct}% Cash / ${onlinePct}% Online`, ...totals });
});

initPostgres().then(() => {
  app.listen(PORT, () => console.log(`SpendPulse ${APP_VERSION} running on port ${PORT}`));
});
