# I.E.R.T Result Management System: local server

A Node.js server that connects the web page to the MySQL database. Everything runs on your own computer.

```
Browser (front.html + javascript.js)  →  Node server (src/)  →  MySQL (database/sql.sql)
```

The page is served by the same server, so you just open **http://localhost:3000**.
All the rules (Admin vs Super Admin, Draft → Verified → Published, the lock after publishing, the audit log)
are enforced **inside MySQL** by the stored procedures and triggers in `database/sql.sql`. The server only checks
who you are and passes the request on, so the rules cannot be bypassed from the browser.

---

## 1. What to install (once)

| Program | Notes |
|---|---|
| **Node.js** (LTS, version 18 or newer) | https://nodejs.org. Check with `node --version` |
| **MySQL Community Server 8.0.16 or newer** | During setup note the **root password** you choose. MySQL Workbench is handy but optional. |

## 2. Create the database

Pick **one** way. Both run the same file, `database/sql.sql` (it creates the database `student_result_management`, all
tables, views, procedures and demo data).

* **MySQL Workbench:** connect, then **File → Run SQL Script…** → choose `database/sql.sql` → Run.
* **Command line** (from this folder):
  ```
  mysql -u root -p < database\sql.sql
  ```
  If Windows says `mysql` is not recognised, use Workbench instead, or add MySQL's `bin` folder to PATH.

## 3. Set up and start the server

Open a terminal **in this folder** and run:

```
npm install
npm run init
```

`npm run init` creates a file named `.env` with a random login secret. Open `.env` in Notepad and set your MySQL password:

```
DB_USER=root
DB_PASSWORD=your_mysql_password
```

Then:

```
npm run set-demo-passwords
npm start
```

`set-demo-passwords` gives the two demo admins the password `123` (do this once).
When you see `Open in your browser: http://127.0.0.1:3000` and `Database connected`, open that address.

### Demo logins

| Who | Login | Role |
|---|---|---|
| Admin portal | `admin` / `123` | Super Admin |
| Admin portal | `verifier` / `123` | Admin (use this one to enter marks; `admin` verifies and publishes them) |
| Student | roll `IERT2023001`, date of birth `2002-05-15` | Student |
| Student | roll `IERT2023002`, date of birth `2001-11-20` | Student |

## 4. Check that everything works

* `npm test` : 26 automated checks that need **no database** (logins, role rules, every route, the page against the server).
* `npm run smoke` : with the server running, walks through enter → verify → publish → correction → re-exam on your
  **real database** and prints ✔ / ✘ for each step. It leaves a few "Smoke Test" students behind (students with results cannot
  be deleted on purpose).

## 5. Safer database user (recommended)

Using `root` is fine for a demo. For a cleaner setup, edit the password in `database/app-user.sql`, run it as root, and
put `DB_USER=iert_app` and that password in `.env`. That user can read everything and run the procedures, but cannot write to
`Results`, `Re_Exam_Registrations`, `Result_Corrections` or `Audit_Logs` directly.

---

## Folder guide

```
database/sql.sql          the whole database (run once)
database/app-user.sql     optional limited MySQL user
public/front.html         the page          } served by the server
public/javascript.js      the page's code   }
src/index.js              starts the server
src/routes.js             every API endpoint (thin: validate → call a stored procedure)
src/queries.js            what each list sends to the page
src/http.js               router, static files, login rate limit
src/token.js              signed login tokens (JWT, HS256)
src/db.js                 MySQL connection + "who is acting" for the audit log
src/util.js               input checks and MySQL error messages
scripts/                  init-env, set-demo-passwords, smoke
test/                     automated tests (fake database)
```

## How it works (for your viva)

* **Login:** admins send username + password (checked with bcrypt). Students send roll + date of birth. The server returns a
  signed token (valid 8 hours) that the page keeps in `sessionStorage` and sends with every request.
  After 10 wrong attempts from one place the login is blocked for 15 minutes.
* **Roles are never taken from the browser.** The role is inside the signed token; routes that need a Super Admin
  (publish, approve corrections, create/delete admins) are marked `superOnly`, and MySQL checks the role again.
* **Every change goes through a stored procedure** that receives the logged-in admin's id, so the database knows who acted:
  marks are saved as Draft, an admin cannot verify their own entry, only a Super Admin can publish, published rows are locked,
  and every change is written to `Audit_Logs` with old value, new value, time and reason.
* **Students only receive their own published results.** The server filters it; hiding things in the page is not what protects them.
* **Passwords** are stored only as bcrypt hashes and are never sent to the browser.

## Limits to be honest about

* The page loads whole lists (students, results…) and searches / sorts / pages them in the browser. This is comfortable for a few
  thousand students. For tens of thousands, move paging into the API (the SQL views are ready for it).
* The audit screen shows the newest 5000 entries (older ones stay in MySQL).
* No HTTPS and no "forgot password" e-mail: this is meant for a local computer. A Super Admin can set a new password for any admin
  (Admin Management → Reset password).
* By default only this computer can connect (`HOST=127.0.0.1`). Set `HOST=0.0.0.0` in `.env` only if you understand that others on
  your network could then reach the login page.

## Troubleshooting

| Message | What to do |
|---|---|
| `JWT_SECRET is missing` | Run `npm run init`. |
| `Could not connect to MySQL (ECONNREFUSED)` | MySQL is not running. Start the **MySQL80** service (Windows: Services app). |
| `ER_ACCESS_DENIED_ERROR` | Wrong `DB_USER` / `DB_PASSWORD` in `.env`. |
| `ER_BAD_DB_ERROR` / `Unknown database` | `database/sql.sql` has not been run yet (step 2). |
| Admin login says "Invalid admin credentials" | Run `npm run set-demo-passwords`. |
| `EADDRINUSE` | Port 3000 is taken. Set `PORT=3001` in `.env` and open that address. |
| Page says "Cannot reach the server" | The server is not running (`npm start`), or you opened `front.html` by double-clicking. Use http://localhost:3000. |
| `Table … doesn't exist` or odd SQL errors after an update | Re-run `database/sql.sql`. It is safe to run again; it keeps existing data. |
