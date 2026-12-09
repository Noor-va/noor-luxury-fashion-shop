const express = require('express');
const path = require('path');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
require('dotenv').config();

const app = express();
const port = Number(process.env.PORT) || 5000;
const jwtSecret = process.env.JWT_SECRET || 'luxehaus-dev-secret';
const memoryUsers = [];
const memoryEmployees = [];
let pool = null;
let dbReady = false;
let lastGeneratedId = 0;

app.use(cors());
app.use(express.json());
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ message: 'Invalid JSON payload' });
  }
  return next(err);
});
app.use(express.static(path.join(__dirname, 'public')));

function nextUniqueId() {
  const now = Date.now();
  lastGeneratedId = now > lastGeneratedId ? now : lastGeneratedId + 1;
  return lastGeneratedId;
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function parseEmployeeId(rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return null;
  }
  return id;
}

function parseOptionalAge(value) {
  if (value === undefined || value === null || value === '') {
    return { valid: true, value: null };
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 150) {
    return { valid: false, message: 'Age must be a whole number between 0 and 150' };
  }
  return { valid: true, value: num };
}

function parseOptionalSalary(value) {
  if (value === undefined || value === null || value === '') {
    return { valid: true, value: null };
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    return { valid: false, message: 'Salary must be a non-negative number' };
  }
  return { valid: true, value: num };
}

function formatEmployee(row) {
  return {
    id: Number(row.id),
    name: row.name,
    age: row.age === null || row.age === undefined ? null : Number(row.age),
    email: row.email,
    salary: row.salary === null || row.salary === undefined ? null : Number(row.salary),
    city: row.city || ''
  };
}

function createPool() {
  if (!process.env.DB_HOST || !process.env.DB_USER || !process.env.DB_NAME) {
    return null;
  }

  return mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD ?? '',
    database: process.env.DB_NAME,
    decimalNumbers: true,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
  });
}

async function initDB() {
  pool = createPool();

  if (!pool) {
    dbReady = false;
    console.log('No MySQL config found. Using in-memory user store.');
    return;
  }

  try {
    const connection = await pool.getConnection();
    try {
      await connection.query(`
        CREATE TABLE IF NOT EXISTS users (
          id INT AUTO_INCREMENT PRIMARY KEY,
          name VARCHAR(100) NOT NULL,
          email VARCHAR(100) NOT NULL UNIQUE,
          password VARCHAR(255) NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await connection.query(`
        CREATE TABLE IF NOT EXISTS employees (
          id BIGINT PRIMARY KEY,
          name VARCHAR(100) NOT NULL,
          age INT NULL,
          email VARCHAR(100) NOT NULL,
          salary DECIMAL(12,2) NULL,
          city VARCHAR(100) DEFAULT '',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
    } finally {
      connection.release();
    }
    dbReady = true;
    console.log('Database ready');
  } catch (error) {
    dbReady = false;
    if (pool) {
      await pool.end().catch(() => {});
      pool = null;
    }
    console.warn('DB init error, falling back to in-memory store:', error.message);
  }
}

function generateToken(user) {
  return jwt.sign({ id: user.id, email: user.email, name: user.name }, jwtSecret, { expiresIn: '7d' });
}

function getSafeUser(user) {
  return { id: Number(user.id), name: user.name, email: user.email };
}

async function createUserInStore(userData) {
  const hashedPassword = await bcrypt.hash(userData.password, 10);
  const user = {
    id: nextUniqueId(),
    name: userData.name,
    email: userData.email.toLowerCase(),
    password: hashedPassword
  };
  memoryUsers.push(user);
  return user;
}

async function findUserByEmail(email) {
  const normalized = email.trim().toLowerCase();
  if (dbReady && pool) {
    const [rows] = await pool.execute('SELECT * FROM users WHERE email = ?', [normalized]);
    return rows[0] || null;
  }

  return memoryUsers.find((user) => user.email === normalized) || null;
}

async function updateUserPassword(email, newPassword) {
  const normalized = email.trim().toLowerCase();
  const hashedPassword = await bcrypt.hash(newPassword, 10);

  if (dbReady && pool) {
    const [result] = await pool.execute('UPDATE users SET password = ? WHERE email = ?', [hashedPassword, normalized]);
    return result.affectedRows > 0;
  }

  const user = memoryUsers.find((entry) => entry.email === normalized);
  if (!user) {
    return false;
  }

  user.password = hashedPassword;
  return true;
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Authentication required' });
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ message: 'Authentication required' });
  }
  try {
    req.user = jwt.verify(token, jwtSecret);
    return next();
  } catch (error) {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    message: 'LuxeHaus backend is running',
    storage: dbReady ? 'mysql' : 'memory'
  });
});

app.get('/api/employees', requireAuth, async (req, res) => {
  try {
    if (dbReady && pool) {
      const [rows] = await pool.execute('SELECT id, name, age, email, salary, city FROM employees ORDER BY id DESC');
      return res.json(rows.map(formatEmployee));
    }
    const sorted = [...memoryEmployees].sort((a, b) => b.id - a.id).map(formatEmployee);
    return res.json(sorted);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load employees', error: error.message });
  }
});

app.get('/api/employees/:id', requireAuth, async (req, res) => {
  try {
    const employeeId = parseEmployeeId(req.params.id);
    if (!employeeId) {
      return res.status(400).json({ message: 'Invalid employee id' });
    }

    if (dbReady && pool) {
      const [rows] = await pool.execute('SELECT id, name, age, email, salary, city FROM employees WHERE id = ?', [employeeId]);
      if (rows.length === 0) {
        return res.status(404).json({ message: 'Employee not found' });
      }
      return res.json(formatEmployee(rows[0]));
    }

    const employee = memoryEmployees.find((item) => item.id === employeeId);
    if (!employee) {
      return res.status(404).json({ message: 'Employee not found' });
    }
    return res.json(formatEmployee(employee));
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load employee', error: error.message });
  }
});

app.post('/api/employees', requireAuth, async (req, res) => {
  try {
    const { name, age, email, salary, city } = req.body || {};
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const trimmedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const trimmedCity = typeof city === 'string' ? city.trim() : '';

    if (!trimmedName || !trimmedEmail) {
      return res.status(400).json({ message: 'Name and email are required' });
    }
    if (!isValidEmail(trimmedEmail)) {
      return res.status(400).json({ message: 'Please provide a valid email address' });
    }

    const parsedAge = parseOptionalAge(age);
    if (!parsedAge.valid) {
      return res.status(400).json({ message: parsedAge.message });
    }

    const parsedSalary = parseOptionalSalary(salary);
    if (!parsedSalary.valid) {
      return res.status(400).json({ message: parsedSalary.message });
    }

    const employee = {
      id: nextUniqueId(),
      name: trimmedName,
      age: parsedAge.value,
      email: trimmedEmail,
      salary: parsedSalary.value,
      city: trimmedCity
    };

    if (dbReady && pool) {
      await pool.execute(
        'INSERT INTO employees (id, name, age, email, salary, city) VALUES (?, ?, ?, ?, ?, ?)',
        [employee.id, employee.name, employee.age, employee.email, employee.salary, employee.city]
      );
      return res.status(201).json(formatEmployee(employee));
    }

    memoryEmployees.push(employee);
    return res.status(201).json(formatEmployee(employee));
  } catch (error) {
    return res.status(500).json({ message: 'Failed to create employee', error: error.message });
  }
});

app.put('/api/employees/:id', requireAuth, async (req, res) => {
  try {
    const employeeId = parseEmployeeId(req.params.id);
    if (!employeeId) {
      return res.status(400).json({ message: 'Invalid employee id' });
    }

    const { name, age, email, salary, city } = req.body || {};
    const updates = {};

    if (name !== undefined) {
      const trimmedName = typeof name === 'string' ? name.trim() : '';
      if (!trimmedName) {
        return res.status(400).json({ message: 'Name cannot be empty' });
      }
      updates.name = trimmedName;
    }

    if (email !== undefined) {
      const trimmedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      if (!isValidEmail(trimmedEmail)) {
        return res.status(400).json({ message: 'Please provide a valid email address' });
      }
      updates.email = trimmedEmail;
    }

    if (age !== undefined) {
      const parsedAge = parseOptionalAge(age);
      if (!parsedAge.valid) {
        return res.status(400).json({ message: parsedAge.message });
      }
      updates.age = parsedAge.value;
    }

    if (salary !== undefined) {
      const parsedSalary = parseOptionalSalary(salary);
      if (!parsedSalary.valid) {
        return res.status(400).json({ message: parsedSalary.message });
      }
      updates.salary = parsedSalary.value;
    }

    if (city !== undefined) {
      updates.city = typeof city === 'string' ? city.trim() : '';
    }

    if (dbReady && pool) {
      const [rows] = await pool.execute('SELECT id, name, age, email, salary, city FROM employees WHERE id = ?', [employeeId]);
      if (rows.length === 0) {
        return res.status(404).json({ message: 'Employee not found' });
      }
      const updated = formatEmployee({
        ...formatEmployee(rows[0]),
        ...updates
      });
      await pool.execute(
        'UPDATE employees SET name = ?, age = ?, email = ?, salary = ?, city = ? WHERE id = ?',
        [updated.name, updated.age, updated.email, updated.salary, updated.city, employeeId]
      );
      return res.json(updated);
    }

    const index = memoryEmployees.findIndex((employee) => employee.id === employeeId);
    if (index === -1) {
      return res.status(404).json({ message: 'Employee not found' });
    }

    memoryEmployees[index] = formatEmployee({
      ...memoryEmployees[index],
      ...updates
    });

    return res.json(memoryEmployees[index]);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update employee', error: error.message });
  }
});

app.delete('/api/employees/:id', requireAuth, async (req, res) => {
  try {
    const employeeId = parseEmployeeId(req.params.id);
    if (!employeeId) {
      return res.status(400).json({ message: 'Invalid employee id' });
    }

    if (dbReady && pool) {
      const [result] = await pool.execute('DELETE FROM employees WHERE id = ?', [employeeId]);
      if (result.affectedRows === 0) {
        return res.status(404).json({ message: 'Employee not found' });
      }
      return res.json({ deleted: true });
    }

    const initialLength = memoryEmployees.length;
    const filtered = memoryEmployees.filter((employee) => employee.id !== employeeId);

    if (filtered.length === initialLength) {
      return res.status(404).json({ message: 'Employee not found' });
    }

    memoryEmployees.length = 0;
    filtered.forEach((employee) => memoryEmployees.push(employee));
    return res.json({ deleted: true });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete employee', error: error.message });
  }
});

app.post('/api/register', async (req, res) => {
  try {
    const { name, email, password } = req.body || {};
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const rawPassword = typeof password === 'string' ? password : '';

    if (!trimmedName || !normalizedEmail || !rawPassword) {
      return res.status(400).json({ message: 'All fields are required' });
    }
    if (trimmedName.length < 2) {
      return res.status(400).json({ message: 'Name must be at least 2 characters long' });
    }
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({ message: 'Please provide a valid email address' });
    }
    if (rawPassword.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters long' });
    }

    const existingUser = await findUserByEmail(normalizedEmail);
    if (existingUser) {
      return res.status(409).json({ message: 'Email already exists' });
    }

    if (dbReady && pool) {
      const hashedPassword = await bcrypt.hash(rawPassword, 10);
      const [result] = await pool.execute(
        'INSERT INTO users (name, email, password) VALUES (?, ?, ?)',
        [trimmedName, normalizedEmail, hashedPassword]
      );

      const user = { id: Number(result.insertId), name: trimmedName, email: normalizedEmail };
      return res.status(201).json({
        message: 'User registered successfully',
        token: generateToken(user),
        user
      });
    }

    const user = await createUserInStore({ name: trimmedName, email: normalizedEmail, password: rawPassword });
    const safeUser = getSafeUser(user);
    return res.status(201).json({
      message: 'User registered successfully',
      token: generateToken(safeUser),
      user: safeUser
    });
  } catch (error) {
    if (error && error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Email already exists' });
    }
    return res.status(500).json({ message: 'Registration failed', error: error.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const rawPassword = typeof password === 'string' ? password : '';

    if (!normalizedEmail || !rawPassword) {
      return res.status(400).json({ message: 'Email and password are required' });
    }

    const user = await findUserByEmail(normalizedEmail);
    if (!user) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const isValid = await bcrypt.compare(rawPassword, user.password);
    if (!isValid) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const safeUser = getSafeUser(user);
    return res.json({
      message: 'Login successful',
      token: generateToken(safeUser),
      user: safeUser
    });
  } catch (error) {
    return res.status(500).json({ message: 'Login failed', error: error.message });
  }
});

app.post('/api/reset-password', requireAuth, async (req, res) => {
  try {
    const { email, newPassword } = req.body || {};
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const rawNewPassword = typeof newPassword === 'string' ? newPassword : '';

    if (!normalizedEmail || !rawNewPassword) {
      return res.status(400).json({ message: 'Email and new password are required' });
    }
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({ message: 'Please provide a valid email address' });
    }
    if (rawNewPassword.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters long' });
    }

    if ((req.user.email || '').toLowerCase() !== normalizedEmail) {
      return res.status(403).json({ message: 'Forbidden: cannot reset another user password' });
    }

    const updated = await updateUserPassword(normalizedEmail, rawNewPassword);
    if (!updated) {
      return res.status(404).json({ message: 'No account found with that email' });
    }

    return res.json({ message: 'Password reset successfully' });
  } catch (error) {
    return res.status(500).json({ message: 'Password reset failed', error: error.message });
  }
});

async function handleGetProfile(req, res) {
  try {
    if (dbReady && pool) {
      const [rows] = await pool.execute('SELECT id, name, email FROM users WHERE id = ?', [req.user.id]);
      if (rows.length === 0) {
        return res.status(404).json({ message: 'User not found' });
      }
      return res.json({ user: getSafeUser(rows[0]) });
    }

    const user = memoryUsers.find((entry) => entry.id === req.user.id || entry.email === req.user.email);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    return res.json({ user: getSafeUser(user) });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load profile', error: error.message });
  }
}

app.get('/api/profile', requireAuth, handleGetProfile);
app.get('/api/me', requireAuth, handleGetProfile);

app.use('/api', (req, res) => {
  res.status(404).json({ message: 'API endpoint not found' });
});

async function startServer() {
  await initDB();
  const server = app.listen(port, () => {
    console.log(`Server running on http://localhost:${port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      if (pool) {
        await pool.end().catch(() => {});
      }
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startServer();
