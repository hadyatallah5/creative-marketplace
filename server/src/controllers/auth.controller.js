import jwt from 'jsonwebtoken';
import User, { USER_ROLES } from '../models/User.js';

function signToken(user) {
  return jwt.sign({ sub: user._id.toString(), role: user.role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });
}

export async function register(req, res, next) {
  try {
    const { name, email, password, phone, role } = req.body;

    if (!name || !email || !password || !phone || !role) {
      return res.status(400).json({ error: 'name, email, password, phone and role are required' });
    }
    if (!USER_ROLES.includes(role)) {
      return res.status(400).json({ error: `role must be one of: ${USER_ROLES.join(', ')}` });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'password must be at least 6 characters' });
    }

    const existing = await User.findOne({ email: String(email).toLowerCase() });
    if (existing) return res.status(409).json({ error: 'Email is already registered' });

    const user = await User.create({ name, email, password, phone, role });

    return res.status(201).json({ token: signToken(user), user: user.toPublicJSON() });
  } catch (err) {
    return next(err);
  }
}

export async function login(req, res, next) {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }

    const user = await User.findOne({ email: String(email).toLowerCase() }).select('+password');
    if (!user || !(await user.comparePassword(password))) {
      return res.status(401).json({ error: 'Wrong email or password' });
    }

    return res.json({ token: signToken(user), user: user.toPublicJSON() });
  } catch (err) {
    return next(err);
  }
}

export async function me(req, res) {
  res.json({ user: req.user.toPublicJSON() });
}
