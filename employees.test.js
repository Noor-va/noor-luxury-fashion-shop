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

function requestJson(port, method, pathName, payload = null, token = null) {
  return new Promise((resolve, reject) => {
    const data = payload !== null ? JSON.stringify(payload) : null;
    const options = {
      hostname: '127.0.0.1',
      port,
      path: pathName,
      method,
      headers: {}
    };

    if (token) {
      options.headers.Authorization = `Bearer ${token}`;
    }

    if (data !== null) {
      options.headers['Content-Type'] = 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(data);
    }

    const req = http.request(options, (res) => {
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

test('employee CRUD endpoints work with auth and validation (in-memory)', async () => {
  const port = 4102;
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

    // Unauthenticated requests should return 401
    const unauth = await requestJson(port, 'GET', '/api/employees');
    assert.equal(unauth.status, 401);

    const auth = await requestJson(port, 'POST', '/api/register', {
      name: 'Admin User',
      email: 'admin@example.com',
      password: 'Password123!'
    });
    assert.equal(auth.status, 201);
    assert.ok(auth.body.token);
    const token = auth.body.token;

    // Invalid employee payload -> 400
    const badCreate = await requestJson(port, 'POST', '/api/employees', {
      name: 'Ali Khan',
      email: 'invalid-email',
      salary: -100
    }, token);
    assert.equal(badCreate.status, 400);

    // Create employee
    const created = await requestJson(port, 'POST', '/api/employees', {
      name: 'Ali Khan',
      age: 30,
      email: 'ali@example.com',
      salary: 50000,
      city: 'Karachi'
    }, token);
    assert.equal(created.status, 201);
    assert.equal(created.body.name, 'Ali Khan');
    assert.equal(created.body.email, 'ali@example.com');
    assert.equal(created.body.salary, 50000);
    assert.ok(created.body.id);

    // Read list and single
    const list = await requestJson(port, 'GET', '/api/employees', null, token);
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body));
    assert.ok(list.body.some((employee) => employee.id === created.body.id));

    const single = await requestJson(port, 'GET', `/api/employees/${created.body.id}`, null, token);
    assert.equal(single.status, 200);
    assert.equal(single.body.id, created.body.id);

    const invalidId = await requestJson(port, 'PUT', '/api/employees/not-a-number', { name: 'X' }, token);
    assert.equal(invalidId.status, 400);

    // Update employee (including 0 salary edge case -> then 55000)
    const updatedZero = await requestJson(port, 'PUT', `/api/employees/${created.body.id}`, {
      salary: 0
    }, token);
    assert.equal(updatedZero.status, 200);
    assert.equal(updatedZero.body.salary, 0);

    const updated = await requestJson(port, 'PUT', `/api/employees/${created.body.id}`, {
      ...created.body,
      salary: 55000,
      city: 'Lahore'
    }, token);
    assert.equal(updated.status, 200);
    assert.equal(updated.body.salary, 55000);
    assert.equal(updated.body.city, 'Lahore');

    // Delete employee
    const removed = await requestJson(port, 'DELETE', `/api/employees/${created.body.id}`, null, token);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.deleted, true);

    const removedAgain = await requestJson(port, 'DELETE', `/api/employees/${created.body.id}`, null, token);
    assert.equal(removedAgain.status, 404);
  } finally {
    serverProcess.kill('SIGTERM');
  }
});

test('employee CRUD endpoints persist to local MySQL with numeric salary', async () => {
  const port = 4104;
  const uniqueEmail = `mysql-emp-admin-${Date.now()}@example.com`;
  let createdEmployeeId = null;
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

    const auth = await requestJson(port, 'POST', '/api/register', {
      name: 'MySQL Admin',
      email: uniqueEmail,
      password: 'Password123!'
    });
    assert.equal(auth.status, 201);
    const token = auth.body.token;

    const created = await requestJson(port, 'POST', '/api/employees', {
      name: 'Sara Malik',
      age: 28,
      email: 'sara.malik@example.com',
      salary: 75000.5,
      city: 'Islamabad'
    }, token);
    assert.equal(created.status, 201);
    createdEmployeeId = created.body.id;

    const list = await requestJson(port, 'GET', '/api/employees', null, token);
    assert.equal(list.status, 200);
    const found = list.body.find((e) => e.id === createdEmployeeId);
    assert.ok(found);
    assert.equal(typeof found.salary, 'number');
    assert.equal(found.salary, 75000.5);

    const updated = await requestJson(port, 'PUT', `/api/employees/${createdEmployeeId}`, {
      salary: 82000,
      city: 'Karachi'
    }, token);
    assert.equal(updated.status, 200);
    assert.equal(updated.body.salary, 82000);
    assert.equal(updated.body.city, 'Karachi');

    const removed = await requestJson(port, 'DELETE', `/api/employees/${createdEmployeeId}`, null, token);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.deleted, true);
    createdEmployeeId = null;
  } finally {
    serverProcess.kill('SIGTERM');
    const conn = await mysql.createConnection({
      host: 'localhost',
      user: 'root',
      password: '',
      database: 'luxehaus'
    });
    if (createdEmployeeId) {
      await conn.execute('DELETE FROM employees WHERE id = ?', [createdEmployeeId]);
    }
    await conn.execute('DELETE FROM users WHERE email = ?', [uniqueEmail]);
    await conn.end();
  }
});
