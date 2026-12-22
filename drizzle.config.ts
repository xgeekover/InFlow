import { defineConfig } from 'drizzle-kit';

export default defineConfig({ dialect: 'sqlite', schema: './src/host/storage/schema.ts', out: './drizzle' });
