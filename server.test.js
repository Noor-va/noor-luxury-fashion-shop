const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const http = require('http');
const mysql = require('mysql2/promise');

function waitForServer(port, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();

    const tryConnect = () => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/api/health', method: 'GET' }, (res) => {
        res.resume();
        resolve();
      });

      req.on('error', () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Server did not start on port ${port}`));
          return;
        }
        setTimeout(tryConnect, 200);
      });

      req.end();
    };

    tryConnect();
  });
}

function requestJson(port, method, pathName, payload = null, token = null, rawBody = null) {
  return new Promise((resolve, reject) => {
    const data = rawBody !== null ? rawBody : (payload !== null ? JSON.stringify(payload) : null);
    const headers = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (data !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathName,
      method,
      headers
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        try {
          resolve({
            status: res.statusCode,
            body: body ? JSON.parse(body) : {}
          });
        } catch (error) {
          reject(new Error(`Invalid JSON response (${res.statusCode}): ${body}`));
        }
      });
    });

    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

test('auth endpoints work without database configuration (in-memory fallback)', async () => {
  const port = 4101;
  const serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      DB_HOST: '',
      DB_USER: '',
      DB_PASSWORD: '',
      DB_NAME: '',
      JWT_SECRET: 'test-secret'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(port, 10000);

    const health = await requestJson(port, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.storage, 'memory');

    // Validation errors
    const badEmail = await requestJson(port, 'POST', '/api/register', {
      name: 'Test User',
      email: 'not-an-email',
      password: 'Password123!'
    });
    assert.equal(badEmail.status, 400);

    const shortPwd = await requestJson(port, 'POST', '/api/register', {
      name: 'Test User',
      email: 'test@example.com',
      password: '123'
    });
    assert.equal(shortPwd.status, 400);

    // Register
    const registered = await requestJson(port, 'POST', '/api/register', {
      name: 'Test User',
      email: 'Test@Example.com',
      password: 'Password123!'
    });
    assert.equal(registered.status, 201);
    assert.equal(registered.body.message, 'User registered successfully');
    assert.ok(registered.body.token);
    assert.equal(registered.body.user.email, 'test@example.com');

    // Duplicate email -> 409
    const duplicate = await requestJson(port, 'POST', '/api/register', {
      name: 'Test User',
      email: 'test@example.com',
      password: 'Password123!'
    });
    assert.equal(duplicate.status, 409);

    // Login success & failure
    const badLogin = await requestJson(port, 'POST', '/api/login', {
      email: 'test@example.com',
      password: 'WrongPassword!'
    });
    assert.equal(badLogin.status, 401);

    const login = await requestJson(port, 'POST', '/api/login', {
      email: 'TEST@example.com',
      password: 'Password123!'
    });
    assert.equal(login.status, 200);
    assert.ok(login.body.token);
    assert.equal(login.body.user.email, 'test@example.com');

    // Profile & /api/me
    const unauthProfile = await requestJson(port, 'GET', '/api/profile');
    assert.equal(unauthProfile.status, 401);

    const profile = await requestJson(port, 'GET', '/api/profile', null, login.body.token);
    assert.equal(profile.status, 200);
    assert.equal(profile.body.user.email, 'test@example.com');

    const me = await requestJson(port, 'GET', '/api/me', null, login.body.token);
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, 'test@example.com');

    // Reset password: unauthenticated -> 401, wrong email -> 403, own email -> 200
    const unauthReset = await requestJson(port, 'POST', '/api/reset-password', {
      email: 'test@example.com',
      newPassword: 'NewPassword456!'
    });
    assert.equal(unauthReset.status, 401);

    const forbiddenReset = await requestJson(port, 'POST', '/api/reset-password', {
      email: 'other@example.com',
      newPassword: 'NewPassword456!'
    }, login.body.token);
    assert.equal(forbiddenReset.status, 403);

    const resetOk = await requestJson(port, 'POST', '/api/reset-password', {
      email: 'test@example.com',
      newPassword: 'NewPassword456!'
    }, login.body.token);
    assert.equal(resetOk.status, 200);

    const relogin = await requestJson(port, 'POST', '/api/login', {
      email: 'test@example.com',
      password: 'NewPassword456!'
    });
    assert.equal(relogin.status, 200);

    // Invalid JSON -> 400, unknown API route -> 404
    const badJson = await requestJson(port, 'POST', '/api/login', null, null, '{invalid json');
    assert.equal(badJson.status, 400);

    const notFound = await requestJson(port, 'GET', '/api/does-not-exist');
    assert.equal(notFound.status, 404);
  } finally {
    serverProcess.kill('SIGTERM');
  }
});

test('auth endpoints persist to local MySQL when configured', async () => {
  const port = 4103;
  const uniqueEmail = `mysql-auth-${Date.now()}@example.com`;
  const serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      DB_HOST: 'localhost',
      DB_USER: 'root',
      DB_PASSWORD: '',
      DB_NAME: 'luxehaus',
      JWT_SECRET: 'test-secret'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(port, 10000);

    const health = await requestJson(port, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.storage, 'mysql');

    const registered = await requestJson(port, 'POST', '/api/register', {
      name: 'MySQL Test User',
      email: uniqueEmail,
      password: 'Password123!'
    });
    assert.equal(registered.status, 201);
    assert.ok(registered.body.token);

    const profile = await requestJson(port, 'GET', '/api/profile', null, registered.body.token);
    assert.equal(profile.status, 200);
    assert.equal(profile.body.user.email, uniqueEmail);

    const reset = await requestJson(port, 'POST', '/api/reset-password', {
      email: uniqueEmail,
      newPassword: 'UpdatedPassword789!'
    }, registered.body.token);
    assert.equal(reset.status, 200);

    const login = await requestJson(port, 'POST', '/api/login', {
      email: uniqueEmail,
      password: 'UpdatedPassword789!'
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.email, uniqueEmail);
  } finally {
    serverProcess.kill('SIGTERM');
    const conn = await mysql.createConnection({
      host: 'localhost',
      user: 'root',
      password: '',
      database: 'luxehaus'
    });
    await conn.execute('DELETE FROM users WHERE email = ?', [uniqueEmail]);
    await conn.end();
  }
});
