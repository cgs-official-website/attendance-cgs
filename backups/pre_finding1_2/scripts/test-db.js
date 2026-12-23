import pg from "pg";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../../../server/.env") });
dotenv.config();

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("❌ DATABASE_URL environment variable is required.");
  process.exit(1);
}
console.log("Connecting to PostgreSQL using DATABASE_URL...");

const client = new pg.Client({
  connectionString: url,
  ssl: { rejectUnauthorized: false }
});

client.connect(async (err) => {
  if (err) {
    console.error("❌ Connection Failed:", err.message);
    process.exit(1);
  } else {
    console.log("✅ Successfully connected to Railway PostgreSQL!");
    const res = await client.query("SELECT NOW() as current_time, version() as pg_version;");
    console.log("Database Time:", res.rows[0].current_time);
    console.log("Postgres Version:", res.rows[0].pg_version);
    await client.end();
    process.exit(0);
  }
});
