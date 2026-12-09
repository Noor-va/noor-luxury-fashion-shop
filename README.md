# Noor Luxury Fashion House (LuxeHaus)

Complete full-stack web application (Express.js + MySQL with automatic in-memory fallback).

## Quick Start

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **(Optional) Import MySQL Database:**
   - Import `luxehaus.sql` into phpMyAdmin or MySQL CLI:
     ```bash
     mysql -u root < luxehaus.sql
     ```
   - Copy `.env.example` to `.env` and update your MySQL credentials if needed:
     ```env
     DB_HOST=localhost
     DB_USER=root
     DB_PASSWORD=
     DB_NAME=luxehaus
     PORT=5000
     JWT_SECRET=change_this_to_a_strong_secret
     ```
   *(If MySQL is not running, the server automatically falls back to in-memory storage so the website still works out of the box.)*

3. **Start the server:**
   ```bash
   node server.js
   ```

4. **Open in browser:**
   Visit `http://localhost:5000` (do **not** open `public/index.html` directly via `file://`).

## Tests
```bash
node --test
```
