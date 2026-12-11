# ClassPulse — Student Attendance Website

A lightweight, zero-dependency web application for teachers to take daily class attendance and for students to check their personal attendance records.

## Quick Start (Local)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Start the server:
   ```bash
   npm start
   ```
3. Open **http://localhost:3000** in your browser.

When `DATABASE_URL` is not set, data is stored locally in `data/db.json` (seeded automatically on first run).

## Connect an Online Database (PostgreSQL)

To deploy ClassPulse online (on **Render**, **Railway**, **Fly.io**, etc.) with persistent cloud storage:

1. Create a free PostgreSQL database on **Neon** (`https://neon.tech`), **Supabase** (`https://supabase.com`), or **Render**.
2. Copy the PostgreSQL connection string (`DATABASE_URL`).
3. For local testing with your online database, create a `.env` file (see `.env.example`):
   ```env
   DATABASE_URL=postgresql://username:password@your-host.neon.tech/neondb?sslmode=require
   ```
4. For cloud hosting, set `DATABASE_URL` in your host's **Environment Variables** and run `npm start`.

On startup, [db.js](db.js) automatically creates the PostgreSQL tables (`app_settings`, `classes`, `teachers`, `students`, `attendance_records`) and seeds sample data if the database is empty. Check `/api/health` to confirm `"database": "postgres"`.

## Portals & Initial Setup

- **Staff Portal (`/`)**: Shows **Teacher** and **Admin** login tabs only.
  - Sign in on **Admin** using `ADMIN_USERNAME` (defaults to `admin`) and `ADMIN_PASSCODE` (defaults to `ADMIN123` unless overridden in `.env`).
  - From the **Admin Panel**, create **Classes** (e.g., `B.Tech CSE 5th Sem`), **Subjects** (e.g., `CS-501 — Operating Systems` linked to a class), **Teachers** (with username + passcode, then assign subjects), and **Students** (single or bulk paste from Excel).
- **Student Portal (`/student`)**: Dedicated Student-only page (no Teacher or Admin panels shown).
  - Students sign in with their **Roll No.** and **PIN** to view their personal attendance.

## Features

- **Teacher Portal (`/`)**
  - Select assigned subject & date, search students, and toggle **Present / Late / Absent** with optional notes.
  - Bulk actions (**All Present**, **All Absent**) and live attendance rate summary.
  - **History & Reports**: Filter by subject, **From Date**, **Till Date**, and attendance threshold (**All**, **Below 75%**, **Below 50%**, or **Custom %**), inspect individual student date-by-date logs, and export to Excel (`Sr. No.`, `Student Name`, `Roll No.`, `Total Lectures Attended`, `Total Lectures Delivered`).
- **Student Personal Portal (`/student`)**
  - Personal attendance percentage ring with standing indicator (75% target).
  - Subject-by-subject attendance progress breakdown.
  - Filterable date-by-date personal attendance log with teacher notes.
- **Admin Panel (`/`)**
  - **Overview**: Attendance summary, subject breakdown, and `< 75%` low-attendance alerts.
  - **Classes**: Create/delete classes/batches (e.g. `B.Tech CSE 5th Sem`).
  - **Subjects**: Create/delete subjects linked to a class.
  - **Teachers**: Create/remove teacher accounts, assign subjects, and change passcodes.
  - **Students & PINs**: Add single students or **Bulk Import** tab/comma/space-separated lists (`RollNo<Tab>Name`), filter by class, and reset PINs.
