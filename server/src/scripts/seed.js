/**
 * Demo data: one seller, one buyer and a product whose 3D fields point at the
 * sample files in server/public/models, so the AR button is demoable before any
 * image-to-3D service is wired in.
 *
 * Run with: npm run seed
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDb } from '../config/db.js';
import User from '../models/User.js';
import Product from '../models/Product.js';

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/marketplace';

const SELLER = { name: 'Demo Seller', email: 'seller@creative.test', password: 'demo1234', phone: '+201000000001', role: 'seller' };
const BUYER = { name: 'Demo Buyer', email: 'buyer@creative.test', password: 'demo1234', phone: '+201000000002', role: 'buyer' };

async function upsertUser(data) {
  const existing = await User.findOne({ email: data.email });
  if (existing) return existing;
  return User.create(data);
}

async function main() {
  await connectDb(MONGO_URI);

  const seller = await upsertUser(SELLER);
  await upsertUser(BUYER);

  const existing = await Product.findOne({ name: 'Astronaut (AR demo)', seller: seller._id });
  if (!existing) {
    await Product.create({
      name: 'Astronaut (AR demo)',
      description: 'Sample product used to demo the AR button. Real products use their own photos.',
      price: 1500,
      imageUrl: '/static/demo/astronaut-poster.png',
      modelUrl: '/static/models/astronaut.glb',
      modelStatus: 'ready',
      seller: seller._id,
    });
  }

  console.log('Seeded demo data.');
  console.log(`  seller: ${SELLER.email} / ${SELLER.password}`);
  console.log(`  buyer:  ${BUYER.email} / ${BUYER.password}`);

  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
