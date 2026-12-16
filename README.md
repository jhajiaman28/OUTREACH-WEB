# Phase 1 Outreach Web App — Plain-English Setup Guide (10 Minutes, ₹0 Cost)

This app runs 100% free on **Vercel Hobby** (no credit card required) + **Supabase PostgreSQL**. It has zero WhatsApp coupling, zero AI calls, zero Google Forms, and zero live Google Sheets sync.

## Step 1: Set Up the Database in Supabase (3 Minutes)

1. Open your Supabase project (create a new free project if you want it separate from your old bot, or use an existing one).
2. In the left sidebar, click **SQL Editor** → **New query**.
3. Open `supabase_schema.sql` from the ZIP, copy all text, paste it into Supabase, and click **Run**.
4. *(For safe testing first)* Open `supabase_seed_sample.sql`, copy all text, paste it into a new query, and click **Run**. This adds 10 sample contacts, 4 test callers, and `Dec Sample Event` so you can test every feature on your phone with zero risk.
5. Copy your database connection string: click **Connect** (top bar in Supabase) → **Transaction pooler** (or **Session pooler**) → copy the `postgresql://...` URI and replace `[YOUR-PASSWORD]` with your Supabase database password.

## Step 2: Upload Code to GitHub (2 Minutes)

1. Go to GitHub and create a **new Private repository** (for example: `vsc-outreach-web`).
2. Unzip `Outreach_Web_App_Phase1.zip` and upload all files inside it to that GitHub repository (or push from Termux/laptop).

## Step 3: Deploy on Vercel Free Hobby Plan (3 Minutes)

1. Go to [vercel.com](https://vercel.com) and sign in with your **GitHub account** (choose **Hobby** plan — ₹0, no credit card needed).
2. Click **Add New → Project** and select your `vsc-outreach-web` repository.
3. Before clicking Deploy, expand **Environment Variables** and add these **2 variables**:
   - `DATABASE_URL` → paste your Supabase `postgresql://...` URI from Step 1.
   - `ADMIN_PIN` → pick any 4–6 digit PIN for `/admin` (for example `2468`).
4. Click **Deploy**. In ~40 seconds Vercel gives you a live HTTPS link like `https://vsc-outreach-web.vercel.app`.

## Step 4: Keep Supabase Awake Forever (1 Minute)

Supabase's free plan pauses a database if nobody touches it for 7 straight days.
1. Open your existing **UptimeRobot** account.
2. Add one HTTP monitor pointing to: `https://YOUR-VERCEL-URL.vercel.app/health` (every 30 minutes or daily).
3. That single ping keeps Supabase awake 365 days a year.

## Step 5: Test on Your Phone Before Importing Real Contacts

1. Open `https://YOUR-VERCEL-URL.vercel.app` (Caller Link):
   - Pick **Priya (Test)** → tap **+ Take 5 Contacts**. Notice she gets `Female` contacts first, then `Unknown`, and `Male` only last.
   - Tap **Call**, **WhatsApp**, **Log Call**, try the **Call Back Later** clock picker, and verify the quiet **Callbacks (1)** tab appears only when needed.
2. Open `https://YOUR-VERCEL-URL.vercel.app/admin` (Admin Panel):
   - Enter your `ADMIN_PIN` once (your phone remembers it automatically).
   - Test **Filters**, **Urgent Event Mode**, **Release Pending**, **Start New Event**, and **Download .xlsx Workbook**.

## Step 6: Clear Sample Data & Import Your Real List

When you are ready to go live with real contacts:
1. In Supabase SQL Editor, run this once to wipe only the test rows:
   ```sql
   TRUNCATE call_logs, contacts, callers, events RESTART IDENTITY CASCADE;
   ```
2. Open `/admin` → **Events** → create your real Active Event name.
3. Open `/admin` → **Callers** → add your real callers with their Gender and Allowed Segments (e.g. `GSVM`, `General`, or `ANY`).
4. Open `/admin` → **Import / Export** → upload your cleaned `.xlsx`/`.csv` (columns: `Name, Phone, Gender, Segment, Past History`), check the **3-second Preview** for duplicates or missing genders, and click **Confirm Import**.
