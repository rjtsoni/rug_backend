import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { Admin, Category, ContactMessage, Customer, NewsletterSubscriber, Offer, Order, Page, Product, ProductReview, Settings } from './models.js';

const app = express();
const port = Number(process.env.PORT || 4000);
const xmlEscape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char]));
const siteOrigin = () => (process.env.SITE_URL || process.env.FRONTEND_ORIGIN?.split(',').map(origin => origin.trim()).find(origin => /^https?:\/\/(?!localhost|127\.)/i.test(origin)) || 'https://tanuexport.netlify.app').replace(/\/$/, '');
async function generateSitemap() {
  const [products, categories, pages] = await Promise.all([
    Product.find({ active: true }).select('slug updatedAt').lean(),
    Category.find({ active: true }).select('name updatedAt').lean(),
    Page.find({ active: true }).select('key updatedAt').lean()
  ]);
  const origin = siteOrigin();
  const entries = [
    { loc: origin, priority: '1.0', changefreq: 'daily' },
    { loc: `${origin}/contact`, priority: '0.5', changefreq: 'monthly' },
    ...categories.map(item => ({ loc: `${origin}/collections/${encodeURIComponent(item.name)}`, lastmod: item.updatedAt, priority: '0.8', changefreq: 'weekly' })),
    ...products.map(item => ({ loc: `${origin}/products/${encodeURIComponent(item.slug)}`, lastmod: item.updatedAt, priority: '0.8', changefreq: 'weekly' })),
    ...pages.map(item => ({ loc: `${origin}/pages/${encodeURIComponent(item.key)}`, lastmod: item.updatedAt, priority: '0.5', changefreq: 'monthly' }))
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.map(item => `  <url><loc>${xmlEscape(item.loc)}</loc>${item.lastmod ? `<lastmod>${new Date(item.lastmod).toISOString().slice(0, 10)}</lastmod>` : ''}<changefreq>${item.changefreq}</changefreq><priority>${item.priority}</priority></url>`).join('\n')}\n</urlset>`;
}
let sitemapCache = '';
let sitemapCacheAt = 0;
async function refreshSitemapCache() {
  sitemapCache = await generateSitemap();
  sitemapCacheAt = Date.now();
  console.log(`Sitemap refreshed at ${new Date(sitemapCacheAt).toISOString()}`);
}
function scheduleDailySitemapRefresh() {
  const now = new Date();
  const nextUtcMidnight = new Date(now);
  nextUtcMidnight.setUTCHours(24, 0, 0, 0);
  const timer = setTimeout(async () => {
    try { await refreshSitemapCache(); } catch (error) { console.error('Daily sitemap refresh failed:', error.message); }
    scheduleDailySitemapRefresh();
  }, nextUtcMidnight.getTime() - now.getTime());
  timer.unref?.();
}
// const origins = new Set([
//   ...(process.env.FRONTEND_ORIGIN || 'http://localhost:5173,http://localhost:5174').split(',').map(x => x.trim()),
//   'https://tanuexport.netlify.app',
//   'https://tanurugsadmin.netlify.app',
//   "https://tanurugs.com",
//   "https://api.tanurugs.com",
//   "https://www.tanurugs.com",
//   "https://admin.tanurugs.com"
// ]);


const defaultOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:3000',
  'https://tanuexport.netlify.app',
  'https://tanurugsadmin.netlify.app',
  'https://tanurugs.com',
  'https://www.tanurugs.com',
  'https://admin.tanurugs.com',
  'https://moral-indigo-pelican-33.hostingersite.com',
  'https://api.tanurugs.com'
];

const normalizeOrigin = value => {
  try { return new URL(String(value).trim()).origin; }
  catch { return ''; }
};
const configuredOrigins = (
  process.env.FRONTEND_ORIGINS ||
  process.env.FRONTEND_ORIGIN ||
  ''
)
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

const origins = new Set([
  ...defaultOrigins,
  ...configuredOrigins
].map(normalizeOrigin).filter(Boolean));

app.use(helmet());
app.use('/api/storefront/media', (_req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});
const corsOptions = {
  origin: (origin, done) => {
    if (!origin) return done(null, false);
    const normalizedOrigin = normalizeOrigin(origin);
    if (!origins.has(normalizedOrigin)) {
      console.warn(`Blocked CORS origin: ${origin}`);
      return done(null, false);
    }
    return done(null, origin);
  },
  credentials: true,
  optionsSuccessStatus: 204
};
app.use(cors(corsOptions));
app.use('/api', (_req, res, next) => {
  res.vary('Origin');
  next();
});
const currencyMinorUnits = currency => new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
const toMinorUnits = (amount, currency) => {
  const factor = 10 ** currencyMinorUnits(currency);
  const minorAmount = Math.round(Number(amount) * factor);
  if (!Number.isSafeInteger(minorAmount) || minorAmount <= 0) throw new Error('Order amount is invalid for this currency.');
  return minorAmount;
};
const safeHexEqual = (left, right) => {
  if (!/^[a-f\d]{64}$/i.test(left || '') || !/^[a-f\d]{64}$/i.test(right || '')) return false;
  return crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
};
const razorpayRequest = async (path, { method = 'GET', body } = {}) => {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) throw new Error('Razorpay is not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET on the API server.');
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(12000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const description = data.error?.description || '';
    if (response.status === 401 || /authentication failed|authentication error/i.test(description)) {
      throw new Error('Razorpay rejected the API credentials. Set the matching RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET for the same Test or Live mode on the backend, then restart/redeploy the API.');
    }
    throw new Error(description || 'Razorpay could not process this payment request.');
  }
  return data;
};
app.post('/api/payments/razorpay/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
  if (!secret) return res.status(503).json({ error: 'Razorpay webhook secret is not configured.' });
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const signature = req.get('x-razorpay-signature') || '';
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  if (!safeHexEqual(expected, signature)) return res.status(400).json({ error: 'Invalid webhook signature.' });
  try {
    const event = JSON.parse(rawBody.toString('utf8'));
    const payment = event.payload?.payment?.entity;
    if (!payment?.order_id) return res.sendStatus(200);
    const order = await Order.findOne({ razorpayOrderId: payment.order_id });
    if (!order) return res.sendStatus(200);
    const amountMatches = Number(payment.amount) === toMinorUnits(order.total, order.currency);
    const currencyMatches = String(payment.currency).toUpperCase() === order.currency;
    if (!amountMatches || !currencyMatches) return res.status(400).json({ error: 'Payment amount or currency does not match the order.' });
    if (event.event === 'payment.captured' || event.event === 'order.paid') {
      await Order.updateOne({ _id: order._id, paymentStatus: { $ne: 'paid' } }, { $set: { paymentStatus: 'paid', razorpayPaymentId: payment.id, razorpayPaymentMethod: payment.method || '', razorpayPaymentStatus: payment.status || 'captured', paidAt: new Date(), ...(order.status === 'pending' ? { status: 'confirmed' } : {}) } });
    } else if (event.event === 'payment.authorized' && order.paymentStatus !== 'paid') {
      await Order.updateOne({ _id: order._id, paymentStatus: { $nin: ['paid', 'authorized'] } }, { $set: { paymentStatus: 'authorized', razorpayPaymentId: payment.id, razorpayPaymentMethod: payment.method || '', razorpayPaymentStatus: payment.status || 'authorized' } });
    } else if (event.event === 'payment.failed' && !['paid', 'authorized'].includes(order.paymentStatus)) {
      await Order.updateOne({ _id: order._id, paymentStatus: { $nin: ['paid', 'authorized'] } }, { $set: { paymentStatus: 'failed', razorpayPaymentId: payment.id, razorpayPaymentMethod: payment.method || '', razorpayPaymentStatus: payment.status || 'failed' } });
    }
    return res.sendStatus(200);
  } catch (error) {
    console.error('Razorpay webhook processing failed:', error.message);
    return res.sendStatus(500);
  }
});
app.use(express.json({ limit: '12mb' }));
app.use(['/api/auth/login', '/api/auth/register', '/api/customer/login', '/api/customer/register'], rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }));
app.use('/api/storefront/newsletter', rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false }));
app.use('/api/storefront/contact', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }));

const productReviewRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-7', legacyHeaders: false });

const fail = (res, error, status = 400) => res.status(status).json({ error });
const COOKIE_AGE_MS = 8 * 60 * 60 * 1000;
const cookieSameSite = process.env.NODE_ENV === 'production' ? 'None' : 'Lax';
const readCookie = (req, name) => {
  const item = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : '';
};
const setSession = (res, cookieName, claims) => {
  const token = jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '8h', issuer: 'aara-rugs-api' });
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=${cookieSameSite}; Max-Age=${COOKIE_AGE_MS / 1000}${secure}`);
};
const clearSession = (res, cookieName) => {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=${cookieSameSite}; Max-Age=0${secure}`);
};
const accountInput = z.object({ name: z.string().trim().min(2).max(100), email: z.string().trim().email().max(254), password: z.string().min(8).max(128), mobile: z.string().trim().min(7).max(25) }).strict();
const adminRegisterInput = accountInput.extend({ confirmPassword: z.string().min(8).max(128) }).strict().refine(value => value.password === value.confirmPassword, { message: 'Passwords do not match.', path: ['confirmPassword'] });
const loginInput = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128) }).strict();
const auth = (req, res, next) => {
  try {
    const token = readCookie(req, 'aara_admin_token') || req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) return fail(res, 'Sign in to continue.', 401);
    req.admin = jwt.verify(token, process.env.JWT_SECRET);
    if (req.admin.role !== 'admin' || !req.admin.adminId) return fail(res, 'Admin access is required.', 403);
    return next();
  } catch { return fail(res, 'Your session has expired. Sign in again.', 401); }
};
const customerAuth = (req, res, next) => {
  try {
    const token = readCookie(req, 'rugs_customer_token');
    if (!token) return fail(res, 'Sign in to continue.', 401);
    req.customer = jwt.verify(token, process.env.JWT_SECRET);
    if (req.customer.role !== 'customer' || !req.customer.customerId) return fail(res, 'Customer sign-in is required.', 403);
    return next();
  } catch { return fail(res, 'Your session has expired. Sign in again.', 401); }
};
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const objectBody = schema => (req, res, next) => {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return fail(res, parsed.error.issues.map(x => `${x.path.join('.')}: ${x.message}`).join('; '));
  req.body = parsed.data; return next();
};
app.get('/api/product-videos/:id', asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Product video not found.', 404);
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'productVideos' });
  const [file] = await bucket.find({ _id: new mongoose.Types.ObjectId(req.params.id) }).toArray();
  if (!file) return fail(res, 'Product video not found.', 404);
  res.set('Content-Type', file.metadata?.contentType || 'application/octet-stream').set('Content-Length', String(file.length)).set('Accept-Ranges', 'none').set('Cache-Control', 'public, max-age=31536000, immutable');
  bucket.openDownloadStream(file._id).on('error', error => { if (!res.headersSent) res.status(404).end(); else res.destroy(error); }).pipe(res);
}));
const categoryInput = z.object({ name: z.string().trim().min(1), slug: z.string().trim().min(1), description: z.string().optional(), image: z.string().optional(), note: z.string().optional(), parentCategory: z.string().regex(/^[a-f\d]{24}$/i).nullable().optional(), active: z.boolean().optional(), sortOrder: z.number().optional() }).strict();
const productInput = z.object({ name: z.string().trim().min(1), slug: z.string().trim().min(1), currency: z.string().trim().regex(/^[A-Za-z]{3}$/).transform(value => value.toUpperCase()).optional().default('USD'), type: z.string().optional(), description: z.string().optional(), price: z.number().nonnegative(), discountPercentage: z.number().int().min(0).max(100).optional(), compareAtPrice: z.number().nonnegative().nullable().optional(), image: z.string().optional(), images: z.array(z.string()).optional(), sizes: z.array(z.object({ label: z.string().trim().min(1), length: z.number().nonnegative().optional(), width: z.number().nonnegative(), height: z.number().nonnegative(), squareFeet: z.number().nonnegative(), pricePerSqFt: z.number().nonnegative(), price: z.number().nonnegative(), discountPercentage: z.number().int().min(0).max(100).default(0), images: z.array(z.string()).max(4).optional() }).strict()).optional(), details: z.object({ videos: z.array(z.object({ id: z.string().regex(/^[a-f\d]{24}$/i), name: z.string().max(255), type: z.enum(['video/mp4', 'video/webm']), size: z.number().int().nonnegative() }).strict()).max(5).optional(), sku: z.string().optional(), material: z.string().optional(), texture: z.string().optional(), pileThickness: z.string().optional(), origin: z.string().optional(), highlights: z.string().optional(), care: z.string().optional(), delivery: z.string().optional(), returns: z.string().optional(), freeDelivery: z.boolean().optional(), deliveryCharge: z.number().nonnegative().optional(), craftImage: z.string().optional(), craftEyebrow: z.string().optional(), craftTitle: z.string().optional(), craftDescription: z.string().optional(), craftSecondParagraph: z.string().optional(), craftPoint1Title: z.string().optional(), craftPoint1Caption: z.string().optional(), craftPoint2Title: z.string().optional(), craftPoint2Caption: z.string().optional(), craftPoint3Title: z.string().optional(), craftPoint3Caption: z.string().optional(), craftStep1Title: z.string().optional(), craftStep1Body: z.string().optional(), craftStep2Title: z.string().optional(), craftStep2Body: z.string().optional(), craftStep3Title: z.string().optional(), craftStep3Body: z.string().optional(), craftExpectTitle: z.string().optional(), craftExpect1: z.string().optional(), craftExpect2: z.string().optional(), craftExpect3: z.string().optional() }).strict().optional(), palette: z.array(z.string()).optional(), design: z.string().optional(), category: z.string().min(1), tag: z.string().optional(), featured: z.boolean().optional(), youMayAlsoLike: z.boolean().optional(), active: z.boolean().optional(), stock: z.number().int().nonnegative().optional(), sortOrder: z.number().optional() }).strict();
const pageInput = z.object({ key: z.string().trim().min(1), title: z.string().optional(), subtitle: z.string().optional(), body: z.string().optional(), image: z.string().optional(), active: z.boolean().optional() }).strict();
const offerInput = z.object({ message: z.string().trim().min(1).max(160), active: z.boolean().default(true), sortOrder: z.number().int().min(0).default(0) }).strict();


app.get('/api/health', (_req, res) => res.json({ status: 'ok', database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected' }));
app.get('/sitemap.xml', asyncRoute(async (_req, res) => {
  if (!sitemapCache || Date.now() - sitemapCacheAt > 86400000) await refreshSitemapCache();
  res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(sitemapCache);
}));
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /cart\nDisallow: /checkout\nSitemap: ${siteOrigin()}/sitemap.xml\n`);
});
app.get('/api/auth/setup-status', (_req, res) => res.json({ registrationOpen: true }));
app.post('/api/auth/register', objectBody(adminRegisterInput), asyncRoute(async (req, res) => {
  if (!process.env.JWT_SECRET) return fail(res, 'JWT_SECRET is not configured on the server.', 503);
  const { confirmPassword, ...account } = req.body;
  const admin = await Admin.create({ ...account, email: account.email.toLowerCase() });
  setSession(res, 'aara_admin_token', { role: 'admin', adminId: String(admin._id), email: admin.email });
  return res.status(201).json({ admin: { id: admin._id, name: admin.name, email: admin.email, mobile: admin.mobile } });
}));
app.post('/api/auth/login', objectBody(loginInput), asyncRoute(async (req, res) => {
  if (!process.env.JWT_SECRET) return fail(res, 'JWT_SECRET is not configured on the server.', 503);
  const admin = await Admin.findOne({ email: req.body.email.toLowerCase() }).select('+password');
  if (!admin || !(await bcrypt.compare(req.body.password, admin.password))) return fail(res, 'Email or password is incorrect.', 401);
  setSession(res, 'aara_admin_token', { role: 'admin', adminId: String(admin._id), email: admin.email });
  return res.json({ admin: { id: admin._id, name: admin.name, email: admin.email, mobile: admin.mobile } });
}));
app.get('/api/auth/me', auth, asyncRoute(async (req, res) => {
  const admin = await Admin.findById(req.admin.adminId).select('name email mobile').lean();
  return admin ? res.json({ admin }) : fail(res, 'Admin account not found.', 401);
}));
app.post('/api/auth/logout', (_req, res) => { clearSession(res, 'aara_admin_token'); return res.json({ loggedOut: true }); });

app.post('/api/customer/register', objectBody(accountInput), asyncRoute(async (req, res) => {
  if (!process.env.JWT_SECRET) return fail(res, 'JWT_SECRET is not configured on the server.', 503);
  const customer = await Customer.create({ ...req.body, email: req.body.email.toLowerCase() });
  setSession(res, 'rugs_customer_token', { role: 'customer', customerId: String(customer._id), email: customer.email });
  return res.status(201).json({ customer: { id: customer._id, name: customer.name, email: customer.email, mobile: customer.mobile } });
}));
app.post('/api/customer/login', objectBody(loginInput), asyncRoute(async (req, res) => {
  const customer = await Customer.findOne({ email: req.body.email.toLowerCase() }).select('+password');
  if (!customer || !(await bcrypt.compare(req.body.password, customer.password))) return fail(res, 'Email or password is incorrect.', 401);
  setSession(res, 'rugs_customer_token', { role: 'customer', customerId: String(customer._id), email: customer.email });
  return res.json({ customer: { id: customer._id, name: customer.name, email: customer.email, mobile: customer.mobile } });
}));
app.get('/api/customer/me', asyncRoute(async (req, res) => {
  const token = readCookie(req, 'rugs_customer_token');
  if (!token) return res.json({ customer: null });

  let session;
  try {
    session = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    clearSession(res, 'rugs_customer_token');
    return res.json({ customer: null });
  }
  if (session.role !== 'customer' || !session.customerId) {
    clearSession(res, 'rugs_customer_token');
    return res.json({ customer: null });
  }

  const customer = await Customer.findById(session.customerId).select('name email mobile address city state postalCode').lean();
  if (!customer) {
    clearSession(res, 'rugs_customer_token');
    return res.json({ customer: null });
  }
  return res.json({ customer });
}));
const customerProfileInput = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  mobile: z.string().trim().min(7).max(25),
  address: z.string().trim().max(500).optional().default(''),
  city: z.string().trim().max(100).optional().default(''),
  state: z.string().trim().max(100).optional().default(''),
  postalCode: z.string().trim().max(20).optional().default('')
}).strict();
app.put('/api/customer/profile', customerAuth, objectBody(customerProfileInput), asyncRoute(async (req, res) => {
  const customer = await Customer.findByIdAndUpdate(req.customer.customerId, { $set: { ...req.body, email: req.body.email.toLowerCase() } }, { new: true, runValidators: true }).select('name email mobile address city state postalCode').lean();
  if (!customer) return fail(res, 'Customer account not found.', 401);
  return res.json({ customer });
}));
app.post('/api/customer/logout', (_req, res) => { clearSession(res, 'rugs_customer_token'); return res.json({ loggedOut: true }); });
const customOrderSizeInput = z.object({
  height: z.number().positive().max(100),
  width: z.number().positive().max(100),
  unit: z.literal('ft').default('ft')
}).strict();
const customerOrderInput = z.object({
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/).transform(value => value.toUpperCase()).optional().default('USD'),
  shipping: z.object({ name: z.string().trim().min(2).max(100), email: z.string().trim().email().max(254), mobile: z.string().trim().min(7).max(25), address: z.string().trim().min(5).max(500), city: z.string().trim().min(2).max(100), state: z.string().trim().max(100).optional().default(''), postalCode: z.string().trim().min(3).max(20) }).strict(),
  items: z.array(z.object({ productId: z.string().regex(/^[a-f\d]{24}$/i), size: z.string().trim().max(80).optional().default(''), quantity: z.number().int().min(1).max(20), fringes: z.enum(['with fringes', 'without fringes']).optional().default('without fringes'), customSize: customOrderSizeInput.optional() }).strict()).min(1).max(50)
}).strict();
const createOrder = async (req, res, customer = null, verifiedProducts = null, verifiedLookupMs = 0) => {
  if (!process.env.RAZORPAY_KEY_ID?.trim() || !process.env.RAZORPAY_KEY_SECRET?.trim()) return fail(res, 'Online payment is not configured yet. Please contact the store.', 503);
  const requestStartedAt = Date.now();
  let productLookupMs = verifiedLookupMs;
  let products = verifiedProducts;
  if (!products) {
    const lookupStartedAt = Date.now();
    products = await Product.find({ _id: { $in: req.body.items.map(item => item.productId) }, active: true })
      .select('_id name currency price discountPercentage image sizes.label sizes.price sizes.discountPercentage details.sku')
      .lean();
    productLookupMs = Date.now() - lookupStartedAt;
  }
  const productMap = new Map(products.map(item => [String(item._id), item]));
  const orderItems = [];
  for (const line of req.body.items) {
    const product = productMap.get(line.productId);
    if (!product) return fail(res, 'A product in your cart is no longer available.', 404);
    const variant = line.customSize ? null : (product.sizes || []).find(item => item.label === line.size);
    if (!line.customSize && (product.sizes || []).length && !variant) return fail(res, `Choose a valid size for ${product.name}.`);
    const regularPrice = line.customSize
      ? line.customSize.height * line.customSize.width * 15
      : Number(variant?.price ?? product.price) || 0;
    const discount = line.customSize ? 0 : Math.min(100, Math.max(0, Number(variant?.discountPercentage ?? product.discountPercentage) || 0));
    const unitPrice = Math.round(regularPrice * (1 - discount / 100) * 100) / 100;
    orderItems.push({ product: product._id, name: product.name, sku: product.details?.sku || '', image: product.image || '', size: line.customSize ? `Custom ${line.customSize.height} × ${line.customSize.width} ft` : line.size, fringes: line.fringes, ...(line.customSize ? { customSize: line.customSize } : {}), unitPrice, quantity: line.quantity, lineTotal: unitPrice * line.quantity });
  }
  const shipping = { ...req.body.shipping, email: req.body.shipping.email.toLowerCase() };
  const customerUpdate = customer ? Customer.findByIdAndUpdate(customer._id, { $set: shipping }) : Promise.resolve(null);
  const subtotal = orderItems.reduce((sum, item) => sum + item.lineTotal, 0);
  const currency = products.find(product => product.currency)?.currency || req.body.currency || 'USD';
  const saveStartedAt = Date.now();
  const order = await Order.create({ orderNumber: `AARA-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`, customer: customer?._id || null, customerDetails: shipping, items: orderItems, currency, subtotal, shippingCharge: 0, total: subtotal, status: 'pending', paymentStatus: 'unpaid', paymentProvider: 'razorpay' });
  await customerUpdate;
  let gatewayOrder;
  try {
    gatewayOrder = await razorpayRequest('/orders', {
      method: 'POST', body: {
        amount: toMinorUnits(order.total, order.currency),
        currency: order.currency,
        receipt: order.orderNumber,
        notes: { storeOrderId: String(order._id), orderNumber: order.orderNumber }
      }
    });
  } catch (error) {
    console.error('Razorpay order creation failed:', error.message);
    return fail(res, error.message || 'Could not start Razorpay checkout.', 502);
  }
  order.razorpayOrderId = gatewayOrder.id;
  order.razorpayPaymentStatus = gatewayOrder.status || 'created';
  order.paymentStatus = 'created';
  await order.save();
  console.info('Order API timing', JSON.stringify({ productLookupMs, saveMs: Date.now() - saveStartedAt, totalMs: Date.now() - requestStartedAt, authenticatedCustomer: Boolean(customer) }));
  return res.status(201).json({
    order,
    checkout: { keyId: process.env.RAZORPAY_KEY_ID.trim(), razorpayOrderId: gatewayOrder.id, amount: gatewayOrder.amount, currency: gatewayOrder.currency }
  });
};
const checkoutOrderRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false });
app.post('/api/customer/orders', checkoutOrderRateLimit, customerAuth, objectBody(customerOrderInput), asyncRoute(async (req, res) => {
  const lookupStartedAt = Date.now();
  const [customer, products] = await Promise.all([
    Customer.findById(req.customer.customerId).select('name email mobile address city state postalCode'),
    Product.find({ _id: { $in: req.body.items.map(item => item.productId) }, active: true })
      .select('_id name currency price discountPercentage image sizes.label sizes.price sizes.discountPercentage details.sku')
      .lean()
  ]);
  if (!customer) return fail(res, 'Customer account not found.', 401);
  return createOrder(req, res, customer, products, Date.now() - lookupStartedAt);
}));
app.post('/api/storefront/orders', checkoutOrderRateLimit, objectBody(customerOrderInput), asyncRoute(async (req, res) => createOrder(req, res)));
const razorpayVerificationInput = z.object({
  orderId: z.string().regex(/^[a-f\d]{24}$/i),
  razorpay_order_id: z.string().trim().min(5).max(100),
  razorpay_payment_id: z.string().trim().min(5).max(100),
  razorpay_signature: z.string().regex(/^[a-f\d]{64}$/i)
}).strict();
app.post('/api/payments/razorpay/verify', checkoutOrderRateLimit, objectBody(razorpayVerificationInput), asyncRoute(async (req, res) => {
  const { orderId, razorpay_order_id: gatewayOrderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;
  const order = await Order.findById(orderId);
  if (!order || !order.razorpayOrderId || order.razorpayOrderId !== gatewayOrderId) return fail(res, 'Payment does not match an order.', 400);
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  const expected = crypto.createHmac('sha256', keySecret || '').update(`${order.razorpayOrderId}|${paymentId}`).digest('hex');
  if (!keySecret || !safeHexEqual(expected, signature)) return fail(res, 'Razorpay payment signature is invalid.', 400);
  const payment = await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}`);
  if (payment.order_id !== order.razorpayOrderId || Number(payment.amount) !== toMinorUnits(order.total, order.currency) || String(payment.currency).toUpperCase() !== order.currency) {
    return fail(res, 'Payment amount, currency or order does not match.', 400);
  }
  if (payment.status === 'captured') {
    order.paymentStatus = 'paid';
    order.razorpayPaymentStatus = payment.status;
    order.razorpayPaymentId = payment.id;
    order.razorpayPaymentMethod = payment.method || '';
    order.paidAt = order.paidAt || new Date();
    order.status = order.status === 'pending' ? 'confirmed' : order.status;
    await order.save();
    return res.json({ order, paymentConfirmed: true });
  }
  if (payment.status === 'authorized') {
    order.paymentStatus = 'authorized';
    order.razorpayPaymentStatus = payment.status;
    order.razorpayPaymentId = payment.id;
    order.razorpayPaymentMethod = payment.method || '';
    await order.save();
    return res.json({ order, paymentConfirmed: false });
  }
  if (payment.status === 'failed') {
    order.paymentStatus = 'failed';
    order.razorpayPaymentStatus = payment.status;
    order.razorpayPaymentId = payment.id;
    order.razorpayPaymentMethod = payment.method || '';
    await order.save();
    return fail(res, 'Razorpay reports that this payment failed. You may try again.', 402);
  }
  return fail(res, `Payment is ${payment.status || 'pending'} and is not captured yet. Please wait for confirmation.`, 409);
}));
app.get('/api/customer/favorites', customerAuth, asyncRoute(async (req, res) => {
  const customer = await Customer.findById(req.customer.customerId).populate({ path: 'favorites', match: { active: true } }).lean();
  return customer ? res.json({ products: customer.favorites || [] }) : fail(res, 'Customer account not found.', 401);
}));
app.put('/api/customer/favorites/:productId', customerAuth, asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.productId)) return fail(res, 'Invalid product id.');
  const product = await Product.findOne({ _id: req.params.productId, active: true }).select('_id');
  if (!product) return fail(res, 'Product not found.', 404);
  const customer = await Customer.findByIdAndUpdate(req.customer.customerId, { $addToSet: { favorites: product._id } }, { new: true }).populate({ path: 'favorites', match: { active: true } }).lean();
  return customer ? res.json({ products: customer.favorites || [] }) : fail(res, 'Customer account not found.', 401);
}));
app.delete('/api/customer/favorites/:productId', customerAuth, asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.productId)) return fail(res, 'Invalid product id.');
  const customer = await Customer.findByIdAndUpdate(req.customer.customerId, { $pull: { favorites: req.params.productId } }, { new: true }).populate({ path: 'favorites', match: { active: true } }).lean();
  return customer ? res.json({ products: customer.favorites || [] }) : fail(res, 'Customer account not found.', 401);
}));

async function refreshProductReviewStats(productId) {
  const [stats] = await ProductReview.aggregate([
    { $match: { product: new mongoose.Types.ObjectId(productId), approved: true } },
    { $group: { _id: '$product', rating: { $avg: '$rating' }, reviewCount: { $sum: 1 } } }
  ]);
  const rating = stats ? Math.round(stats.rating * 10) / 10 : 0;
  const reviewCount = stats?.reviewCount || 0;
  await Product.findByIdAndUpdate(productId, { $set: { rating, reviewCount } });
  return { rating, reviewCount };
}

async function addProductReviewStats(products) {
  if (!products.length) return products;
  const ids = products.map(product => product._id);
  const stats = await ProductReview.aggregate([
    { $match: { product: { $in: ids }, approved: true } },
    { $group: { _id: '$product', rating: { $avg: '$rating' }, reviewCount: { $sum: 1 } } }
  ]);
  const byProduct = new Map(stats.map(item => [String(item._id), item]));
  return products.map(product => {
    const item = byProduct.get(String(product._id));
    return { ...product, rating: item ? Math.round(item.rating * 10) / 10 : 0, reviewCount: item?.reviewCount || 0 };
  });
}

const productReviewInput = z.object({ name: z.string().trim().min(2).max(100), email: z.string().trim().email().max(254), rating: z.number().int().min(1).max(5), body: z.string().trim().min(5).max(3000), media: z.string().max(3000000).optional().default('') }).strict();
app.get('/api/storefront/products/:productId/reviews', asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.productId)) return fail(res, 'Invalid product id.');
  const product = await Product.findOne({ _id: req.params.productId, active: true }).select('_id');
  if (!product) return fail(res, 'Product not found.', 404);
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
  const filter = { product: product._id, approved: true };
  const [reviews, reviewCount, summary] = await Promise.all([
    ProductReview.find(filter).select('name rating body media createdAt').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ProductReview.countDocuments(filter),
    ProductReview.aggregate([{ $match: filter }, { $group: { _id: '$product', rating: { $avg: '$rating' } } }])
  ]);
  const stats = summary[0] ? { rating: Math.round(summary[0].rating * 10) / 10, reviewCount } : { rating: 0, reviewCount: 0 };
  res.set('Cache-Control', 'no-store');
  return res.json({ reviews, ...stats, page, limit, pages: Math.max(1, Math.ceil(reviewCount / limit)) });
}));
app.post('/api/storefront/products/:productId/reviews', productReviewRateLimit, objectBody(productReviewInput), asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.productId)) return fail(res, 'Invalid product id.');
  const product = await Product.findOne({ _id: req.params.productId, active: true }).select('_id');
  if (!product) return fail(res, 'Product not found.', 404);
  const email = req.body.email.toLowerCase();
  if (await ProductReview.exists({ product: product._id, email })) return fail(res, 'You have already reviewed this product.', 409);
  const review = await ProductReview.create({ ...req.body, email, product: product._id });
  const stats = await refreshProductReviewStats(product._id);
  return res.status(201).json({ review: { _id: review._id, name: review.name, rating: review.rating, body: review.body, media: review.media, createdAt: review.createdAt }, ...stats });
}));

app.get('/api/storefront/product/:productIdOrSlug', asyncRoute(async (req, res) => {
  const value = String(req.params.productIdOrSlug || '').trim();
  const identifierFilter = mongoose.isValidObjectId(value)
    ? { $or: [{ _id: value }, { slug: value }] }
    : { slug: value };
  const product = await Product.findOne({ ...identifierFilter, active: true }).lean();
  if (!product) return fail(res, 'Product not found.', 404);
  return res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=60').json({ product: { ...product, currency: product.currency || 'USD' } });
}));
app.get('/api/storefront/products', asyncRoute(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(48, Math.max(1, Number.parseInt(req.query.limit, 10) || 9));
  const keyword = String(req.query.keyword || '').trim().slice(0, 100);
  const categoryName = String(req.query.category || '').trim().slice(0, 120);
  const filter = { active: true };
  if (keyword) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matcher = new RegExp(escaped, 'i');
    filter.$or = [{ name: matcher }, { type: matcher }, { description: matcher }, { category: matcher }, { 'details.material': matcher }];
  }
  if (categoryName.toLowerCase() === 'new arrivals') {
    filter.tag = 'NEW';
  } else if (categoryName && categoryName.toLowerCase() !== 'all rugs' && categoryName.toLowerCase() !== 'all') {
    const category = await Category.findOne({ name: categoryName }).select('_id').lean();
    let names = [categoryName];
    if (category?._id) {
      const children = await Category.find({ parentCategory: category._id, active: true }).select('name').lean();
      names = [...names, ...children.map(item => item.name)];
    }
    filter.category = { $in: names };
  }
  const [total, productRows] = await Promise.all([
    Product.countDocuments(filter),
    Product.find(filter).select('name slug type currency price discountPercentage compareAtPrice image category tag featured youMayAlsoLike rating reviewCount palette design active stock sortOrder createdAt sizes.label sizes.price sizes.discountPercentage').sort({ sortOrder: 1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean()
  ]);
  res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=60');
  return res.json({ products: productRows.map(product => ({ ...product, currency: product.currency || 'USD' })), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)), keyword, category: categoryName || 'All rugs' });
})); const newsletterInput = z.object({ email: z.string().trim().email().max(254) }).strict();
const contactMessageInput = z.object({ name: z.string().trim().min(2).max(100), email: z.string().trim().email().max(254), phone: z.string().trim().max(30).optional().default(''), subject: z.string().trim().max(160).optional().default('Contact enquiry'), message: z.string().trim().min(5).max(5000) }).strict();
app.post('/api/storefront/contact', objectBody(contactMessageInput), asyncRoute(async (req, res) => {
  const contactMessage = await ContactMessage.create(req.body);
  return res.status(201).json({ submitted: true, id: contactMessage._id });
}));
app.post('/api/storefront/newsletter', objectBody(newsletterInput), asyncRoute(async (req, res) => {
  const email = req.body.email.toLowerCase();
  const subscriber = await NewsletterSubscriber.findOneAndUpdate({ email }, { $setOnInsert: { email } }, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true });
  return res.status(200).json({ subscribed: true, alreadySubscribed: subscriber.createdAt?.getTime() !== subscriber.updatedAt?.getTime() });
}));
const dataImagePattern = '^data:image/(png|jpeg|webp);base64,';
const isDataImageExpression = value => ({ $regexMatch: { input: { $ifNull: [value, ''] }, regex: dataImagePattern } });
const mediaAssetUrl = (path, version = { $ifNull: [{ $toLong: '$updatedAt' }, 0] }) => ({
  $concat: ['/api/storefront/media/', path, '?v=', { $toString: version }]
});
const settingsAssetUrl = path => ({
  $concat: ['/api/storefront/media/settings?path=', path, '&v=', { $toString: { $ifNull: [{ $toLong: '$updatedAt' }, 0] } }]
});
const replaceSettingsImage = path => {
  const value = `$${path}`;
  return { $cond: [isDataImageExpression(value), settingsAssetUrl(path), value] };
};
function mapSettingsImageArray(path, kind) {
  const entries = { $ifNull: [`$${path}`, []] };
  return {
    $map: {
      input: { $range: [0, { $size: entries }] },
      as: 'imageIndex',
      in: {
        $let: {
          vars: { entry: { $arrayElemAt: [`$${path}`, '$$imageIndex'] } },
          in: kind === 'legacy'
            ? {
                $cond: [
                  { $eq: [{ $type: '$$entry' }, 'string'] },
                  { $cond: [isDataImageExpression('$$entry'), settingsAssetUrl({ $concat: [path, '.', { $toString: '$$imageIndex' }] }), '$$entry'] },
                  { $mergeObjects: ['$$entry', { image: { $cond: [isDataImageExpression('$$entry.image'), settingsAssetUrl({ $concat: [path, '.', { $toString: '$$imageIndex' }, '.image'] }), '$$entry.image'] } }] }
                ]
              }
            : { $mergeObjects: ['$$entry', { image: { $cond: [isDataImageExpression('$$entry.image'), settingsAssetUrl({ $concat: [path, '.', { $toString: '$$imageIndex' }, '.image'] }), '$$entry.image'] } }] }
        }
      }
    }
  };
}
function sendStorefrontImage(value, res) {
  const match = typeof value === 'string' && value.match(/^data:(image\/(?:png|jpeg|webp));base64,([a-z\d+/=]+)$/i);
  if (!match) return fail(res, 'Image not found.', 404);
  return res.type(match[1]).set('Cache-Control', 'public, max-age=31536000, immutable').send(Buffer.from(match[2], 'base64'));
}
app.get('/api/storefront/media/settings', asyncRoute(async (req, res) => {
  const path = String(req.query.path || '');
  const staticPaths = new Set(['brand.logoImage', 'homepage.heroImage', 'homepage.bedroomImage', 'homepage.diningImage', 'homepage.livingImage', 'pages.storyImage']);
  const arrayPath = path.match(/^homepage\.(heroSlides|heroImages|materials)\.(\d+)(\.image)?$/);
  if (!staticPaths.has(path) && !arrayPath) return fail(res, 'Image not found.', 404);
  let value;
  if (staticPaths.has(path)) {
    const settings = await Settings.findOne({ key: 'storefront' }).select(path).lean();
    value = path.split('.').reduce((current, key) => current?.[key], settings);
  } else {
    const field = `homepage.${arrayPath[1]}${arrayPath[3] ? '.image' : ''}`;
    const [settings] = await Settings.collection.aggregate([
      { $match: { key: 'storefront' } },
      { $project: { _id: 0, image: { $arrayElemAt: [`$${field}`, Number(arrayPath[2])] } } }
    ]).toArray();
    value = settings?.image;
    if (!arrayPath[3] && value && typeof value === 'object') value = value.image;
  }
  return sendStorefrontImage(value, res);
}));
app.get('/api/storefront/media/categories/:id', asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Image not found.', 404);
  const category = await Category.findById(req.params.id).select('image').lean();
  return sendStorefrontImage(category?.image, res);
}));
app.get('/api/storefront/media/products/:id', asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Image not found.', 404);
  const product = await Product.findById(req.params.id).select('image').lean();
  return sendStorefrontImage(product?.image, res);
}));
app.get('/api/storefront', asyncRoute(async (_req, res) => {
  const settingsPipeline = [
    { $match: { key: 'storefront' } },
    { $set: {
      'brand.logoImage': replaceSettingsImage('brand.logoImage'),
      'homepage.heroImage': replaceSettingsImage('homepage.heroImage'),
      'homepage.bedroomImage': replaceSettingsImage('homepage.bedroomImage'),
      'homepage.diningImage': replaceSettingsImage('homepage.diningImage'),
      'homepage.livingImage': replaceSettingsImage('homepage.livingImage'),
      'homepage.heroSlides': mapSettingsImageArray('homepage.heroSlides', 'objects'),
      'homepage.heroImages': mapSettingsImageArray('homepage.heroImages', 'legacy'),
      'homepage.materials': mapSettingsImageArray('homepage.materials', 'objects'),
      'pages.storyImage': replaceSettingsImage('pages.storyImage')
    } }
  ];
  const productFields = ['name', 'slug', 'type', 'currency', 'price', 'discountPercentage', 'compareAtPrice', 'category', 'tag', 'featured', 'youMayAlsoLike', 'rating', 'reviewCount', 'palette', 'design', 'active', 'stock', 'sortOrder', 'createdAt'];
  const productProjection = Object.fromEntries([...productFields, '_id'].map(field => [field, 1]));
  productProjection.sizes = { $map: { input: { $ifNull: ['$sizes', []] }, as: 'size', in: { label: '$$size.label', price: '$$size.price', discountPercentage: '$$size.discountPercentage' } } };
  const [settingsRows, categories, products, pages, offers] = await Promise.all([
    Settings.collection.aggregate(settingsPipeline).toArray(),
    Category.aggregate([
      { $match: { active: true } },
      { $set: { image: { $cond: [isDataImageExpression('$image'), mediaAssetUrl({ $concat: ['categories/', { $toString: '$_id' }] }), '$image'] } } },
      { $sort: { sortOrder: 1, name: 1 } }
    ]),
    Product.aggregate([
      { $match: { active: true } },
      { $set: { image: { $cond: [isDataImageExpression('$image'), mediaAssetUrl({ $concat: ['products/', { $toString: '$_id' }] }), '$image'] } } },
      { $project: { ...productProjection, image: 1 } },
      { $sort: { sortOrder: 1, createdAt: -1 } }
    ]),
    Page.find({ active: true }).select('-image').lean(),
    Offer.find({ active: true }).sort({ sortOrder: 1, createdAt: 1 }).select('message sortOrder').lean()
  ]);
  const settings = settingsRows[0] || {};
  const productsWithCurrency = products.map(product => ({ ...product, currency: product.currency || 'USD' }));
  res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=60');
  return res.json({ settings, categories, products: productsWithCurrency, pages, offers });
}));
app.use('/api/admin', auth);
app.post('/api/admin/product-videos', express.raw({ type: 'application/octet-stream', limit: '30mb' }), asyncRoute(async (req, res) => {
  const type = req.get('x-video-type');
  if (!['video/mp4', 'video/webm'].includes(type)) return fail(res, 'Choose an MP4 or WebM video.');
  if (!Buffer.isBuffer(req.body) || !req.body.length) return fail(res, 'Choose a video to upload.');
  let name = 'Product video';
  try { name = decodeURIComponent(req.get('x-video-name') || name).slice(0, 255); } catch { return fail(res, 'Invalid video filename.'); }
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'productVideos' });
  const upload = bucket.openUploadStream(name, { metadata: { contentType: type, originalName: name } });
  await new Promise((resolve, reject) => { upload.once('error', reject); upload.once('finish', resolve); upload.end(req.body); });
  return res.status(201).json({ id: String(upload.id), name, type, size: req.body.length });
}));
app.delete('/api/admin/product-videos/:id', asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Product video not found.', 404);
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'productVideos' });
  try { await bucket.delete(new mongoose.Types.ObjectId(req.params.id)); return res.json({ deleted: true }); }
  catch (error) { if (error.code === 'ENOENT') return fail(res, 'Product video not found.', 404); throw error; }
}));
app.get('/api/admin/orders', asyncRoute(async (_req, res) => res.json(await Order.find().sort({ createdAt: -1 }).lean())));
app.get('/api/admin/newsletter-subscribers', asyncRoute(async (_req, res) => res.json(await NewsletterSubscriber.find().sort({ createdAt: -1 }).lean())));
app.get('/api/admin/contact-messages', asyncRoute(async (_req, res) => res.json(await ContactMessage.find().sort({ createdAt: -1 }).lean())));
app.get('/api/admin/product-reviews', asyncRoute(async (_req, res) => res.json(await ProductReview.find().populate('product', 'name category').sort({ createdAt: -1 }).lean())));
const orderStatusInput = z.object({ status: z.enum(['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled']) }).strict();
app.put('/api/admin/orders/:id/status', objectBody(orderStatusInput), asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Invalid order id.');
  const order = await Order.findByIdAndUpdate(req.params.id, { $set: { status: req.body.status } }, { new: true, runValidators: true }).lean();
  return order ? res.json({ order }) : fail(res, 'Order not found.', 404);
}));
app.get('/api/admin/summary', asyncRoute(async (_req, res) => {
  const [products, activeProducts, categories, pages] = await Promise.all([
    Product.countDocuments(),
    Product.countDocuments({ active: true }),
    Category.countDocuments(),
    Page.countDocuments()
  ]);
  res.json({ products, activeProducts, categories, pages });
}));
app.get('/api/admin/settings', asyncRoute(async (_req, res) => res.json(await Settings.findOne({ key: 'storefront' }).lean() || {})));
app.put('/api/admin/settings', asyncRoute(async (req, res) => {
  const allowed = ['brand', 'homepage', 'pages', 'contact', 'navigation', 'footer'];
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some(k => !allowed.includes(k))) return fail(res, 'Send only brand, homepage, pages, contact, navigation or footer settings.');
  const updates = {};
  for (const [section, value] of Object.entries(req.body)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const entries = Object.entries(value);
      if (entries.length) for (const [field, fieldValue] of entries) updates[`${section}.${field}`] = fieldValue;
      // Empty partial groups mean "no fields from this section", so preserve stored values.
    } else updates[section] = value;
  }
  if (!Object.keys(updates).length) return res.json(await Settings.findOne({ key: 'storefront' }).lean() || {});
  const saved = await Settings.findOneAndUpdate({ key: 'storefront' }, { $set: updates, $setOnInsert: { key: 'storefront' } }, { upsert: true, new: true, runValidators: true });
  res.json(saved);
}));
app.get('/api/admin/products', asyncRoute(async (req, res) => {
  if (req.query.summary === '1') {
    const products = await Product.find()
      .select('name slug category price currency active image type featured youMayAlsoLike tag sortOrder')
      .sort({ sortOrder: 1, createdAt: -1 })
      .lean();
    return res.json(products);
  }
  const hasPaging = ['page', 'limit', 'category'].some(key => req.query[key] !== undefined);
  if (!hasPaging) return res.json(await Product.find().sort({ sortOrder: 1, createdAt: -1 }).lean());
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
  const filter = req.query.category ? { category: String(req.query.category) } : {};
  const sort = req.query.latest === '1' ? { createdAt: -1, _id: -1 } : { sortOrder: 1, createdAt: -1 };
  const [items, total] = await Promise.all([
    Product.find(filter).select('name slug category price active createdAt sortOrder').sort(sort).skip((page - 1) * limit).limit(limit).lean(),
    req.query.category ? Product.countDocuments(filter) : Product.estimatedDocumentCount()
  ]);
  return res.json({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
}));
app.get('/api/admin/products/:id', asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Invalid product id.', 400);
  const product = await Product.findById(req.params.id).lean();
  if (!product) return fail(res, 'Product not found.', 404);
  res.set('Cache-Control', 'private, max-age=60');
  if (req.query.view !== 'edit') return res.json(product);
  const gallery = [...new Set([product.image, ...(product.images || []), ...(product.sizes || []).flatMap(size => size.images || [])].filter(Boolean))];
  return res.json({
    ...product,
    image: gallery[0] || '',
    images: gallery.slice(1),
    sizes: (product.sizes || []).map(({ images, ...size }) => ({ ...size, images: [] }))
  });
}));
app.post('/api/admin/products', objectBody(productInput), asyncRoute(async (req, res) => {
  if (req.body.sizes?.some(size => !size.images?.length)) return fail(res, 'Upload at least one photo for every product size.');
  return res.status(201).json(await Product.create(req.body));
}));
app.put('/api/admin/products/:id', objectBody(productInput), asyncRoute(async (req, res) => {
  const existing = await Product.findById(req.params.id).lean();
  if (!existing) return fail(res, 'Product not found.', 404);
  const updates = { ...req.body };
  if (Array.isArray(updates.sizes)) updates.sizes = updates.sizes.map((size, index) => {
    const previous = existing.sizes?.find(item => item.label === size.label) || existing.sizes?.[index];
    const images = Object.prototype.hasOwnProperty.call(size, 'images') ? size.images : previous?.images || (existing.image ? [existing.image] : []);
    return { ...size, images };
  });
  const item = await Product.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
  return item ? res.json(item) : fail(res, 'Product not found.', 404);
}));
app.delete('/api/admin/products/:id', asyncRoute(async (req, res) => { const item = await Product.findByIdAndDelete(req.params.id); return item ? res.json({ deleted: true }) : fail(res, 'Product not found.', 404); }));
app.get('/api/admin/categories', asyncRoute(async (_req, res) => {
  const categories = await Category.find()
    .select('-image')
    .sort({ sortOrder: 1, name: 1 })
    .lean();
  return res.json(categories);
}));
app.get('/api/admin/categories/:id', asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Invalid category id.', 400);
  const category = await Category.findById(req.params.id).lean();
  if (!category) return fail(res, 'Category not found.', 404);
  res.set('Cache-Control', 'private, max-age=60');
  return res.json(category);
}));
const categoryParentError = async (parentId, selfId) => {
  if (!parentId) return '';
  if (!mongoose.isValidObjectId(parentId) || String(parentId) === String(selfId || '')) return 'Choose a valid parent category.';
  if (selfId && await Category.exists({ parentCategory: selfId })) return 'Move or delete this category’s subcategories before changing its parent.';
  const parent = await Category.findById(parentId).select('parentCategory').lean();
  if (!parent) return 'Parent category not found.';
  if (parent.parentCategory) return 'Subcategories can only be one level deep.';
  return '';
};
app.post('/api/admin/categories', objectBody(categoryInput), asyncRoute(async (req, res) => {
  const parentError = await categoryParentError(req.body.parentCategory);
  if (parentError) return fail(res, parentError);
  return res.status(201).json(await Category.create(req.body));
}));
app.put('/api/admin/categories/:id', objectBody(categoryInput), asyncRoute(async (req, res) => {
  const parentError = await categoryParentError(req.body.parentCategory, req.params.id);
  if (parentError) return fail(res, parentError);
  const previous = await Category.findById(req.params.id).select('name').lean();
  const item = await Category.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
  if (item && previous && previous.name !== item.name) await Product.updateMany({ category: previous.name }, { $set: { category: item.name } });
  return item ? res.json(item) : fail(res, 'Category not found.', 404);
}));
app.delete('/api/admin/categories/:id', asyncRoute(async (req, res) => {
  if (await Category.exists({ parentCategory: req.params.id })) return fail(res, 'Move or delete this category’s subcategories first.', 409);
  const existing = await Category.findById(req.params.id).select('name');
  if (existing && await Product.exists({ category: existing.name })) return fail(res, 'Reassign or delete this category’s products first.', 409);
  const item = await Category.findByIdAndDelete(req.params.id);
  return item ? res.json({ deleted: true }) : fail(res, 'Category not found.', 404);
}));
app.get('/api/admin/offers', asyncRoute(async (_req, res) => res.json(await Offer.find().sort({ sortOrder: 1, createdAt: 1 }).lean())));
app.post('/api/admin/offers', objectBody(offerInput), asyncRoute(async (req, res) => res.status(201).json(await Offer.create(req.body))));
app.put('/api/admin/offers/:id', objectBody(offerInput), asyncRoute(async (req, res) => { const item = await Offer.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true }); return item ? res.json(item) : fail(res, 'Offer not found.', 404); }));
app.delete('/api/admin/offers/:id', asyncRoute(async (req, res) => { const item = await Offer.findByIdAndDelete(req.params.id); return item ? res.json({ deleted: true }) : fail(res, 'Offer not found.', 404); })); app.get('/api/admin/pages', asyncRoute(async (_req, res) => res.json(await Page.find().sort({ key: 1 }).lean())));
app.post('/api/admin/pages', objectBody(pageInput), asyncRoute(async (req, res) => res.status(201).json(await Page.create(req.body))));
app.put('/api/admin/pages/:id', objectBody(pageInput), asyncRoute(async (req, res) => { const item = await Page.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true }); return item ? res.json(item) : fail(res, 'Page not found.', 404); }));
app.delete('/api/admin/pages/:id', asyncRoute(async (req, res) => { const item = await Page.findByIdAndDelete(req.params.id); return item ? res.json({ deleted: true }) : fail(res, 'Page not found.', 404); }));
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') return fail(res, 'Request is too large.', 413);
  if (err?.code === 11000) return fail(res, `That ${Object.keys(err.keyPattern || {})[0] || 'value'} is already in use.`, 409);
  if (err?.name === 'CastError') return fail(res, 'The requested record was not found.', 404);
  if (err?.name === 'ValidationError') return fail(res, err.message);
  console.error(err); return fail(res, 'Something went wrong on the server.', 500);
});

mongoose.connect(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aara_rugs')
  .then(() => {
    app.listen(port, () => console.log(`Aara API ready on http://localhost:${port}`));
    scheduleDailySitemapRefresh();
    refreshSitemapCache().catch(error => console.error('Initial sitemap generation failed:', error.message));
  })
  .catch(error => { console.error('MongoDB connection failed:', error.message); process.exit(1); });

