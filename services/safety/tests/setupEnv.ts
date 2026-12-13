/**
 * Jest setupFile: runs before any test module (and so before src/config.ts reads the env).
 * Loads .env.test without overriding variables that are already set, so CI's DATABASE_URL
 * still wins while local runs go to the disposable test database on port 5433.
 */
import path from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../.env.test') });
