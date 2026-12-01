-- Keranjang multi-produk: daftar item order sebagai JSON [{p,qty,unit,mt}].
-- Jalankan sekali: npx wrangler d1 execute convert-key-db --remote --file=migrations/0005_cart.sql
ALTER TABLE orders ADD COLUMN items TEXT;
