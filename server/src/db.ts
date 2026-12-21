import "dotenv/config";
import { Pool } from "pg";
import bcrypt from "bcryptjs";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is missing in .env");
}

const isLocal =
  connectionString.includes("localhost") ||
  connectionString.includes("127.0.0.1");

export const pool = new Pool({
  connectionString,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: 15,
});

export async function initDb() {
  // 1. Users table (role strictly limited to 'fan' or 'admin')
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // 2. Matches table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      overs_limit INT NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'live',
      current_innings INT NOT NULL DEFAULT 1,
      cycle INT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // 3. Balls table (UNIQUE(match_id, seq) prevents duplicate/out-of-order seq)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS balls (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      seq INT NOT NULL,
      cycle INT NOT NULL DEFAULT 1,
      innings INT NOT NULL,
      over_num INT NOT NULL,
      ball_in_over INT NOT NULL,
      batsman TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs INT NOT NULL DEFAULT 0,
      extras INT NOT NULL DEFAULT 0,
      extra_type TEXT,
      is_legal BOOLEAN NOT NULL DEFAULT TRUE,
      is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
      wicket_type TEXT,
      commentary TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (match_id, seq)
    );
  `);

  // 4. Predictions table (UNIQUE constraint stops double predictions even under race conditions)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS predictions (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      cycle INT NOT NULL DEFAULT 1,
      innings INT NOT NULL,
      over_num INT NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
      points INT NOT NULL DEFAULT 0,
      scored BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, match_id, cycle, innings, over_num)
    );
  `);

  // 5. Chat messages table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Seed always-live 'demo' match (idempotent: safe to run on every restart)
  await pool.query(`
    INSERT INTO matches (id, title, team_a, team_b, overs_limit, status)
    VALUES ('demo', 'India AI Premier League - Live Demo', 'Mumbai Strikers', 'Bengaluru Royals', 5, 'live')
    ON CONFLICT (id) DO NOTHING;
  `);

  // Seed admin user (for testing admin-only /simulate)
  const adminEmail = (process.env.ADMIN_EMAIL || "admin@krikbuzz.live").toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || "Admin@12345";
  const adminHash = await bcrypt.hash(adminPassword, 10);

  await pool.query(
    `
    INSERT INTO users (name, email, password_hash, role)
    VALUES ('Match Admin', $1, $2, 'admin')
    ON CONFLICT (email) DO NOTHING;
    `,
    [adminEmail, adminHash]
  );

  console.log("✅ Database tables initialized and seeded");
}