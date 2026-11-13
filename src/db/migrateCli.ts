import { createDatabase } from "./database.ts";
import { migrate } from "./migrate.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const db = await createDatabase(url);
try {
  const applied = await migrate(db, (m) => console.log(m));
  console.log(applied.length ? `${applied.length} migration(s) applied` : "schema up to date");
} finally {
  await db.close();
}
