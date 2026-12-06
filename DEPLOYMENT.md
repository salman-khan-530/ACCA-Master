# ACCA Master — Deployment Guide

This guide describes how to build and deploy **ACCA Master** to production using **Firebase Hosting** or alternative free tier platforms (Vercel, Netlify, Cloudflare Pages).

---

## 1. Prerequisites

- Node.js `v18+` or `v20+` (Developed and tested with Node `v26.8.1`).
- NPM `v10+`.
- A free Firebase project created at [console.firebase.google.com](https://console.firebase.google.com).

---

## 2. Environment Variables Configuration

### Local Development
Copy `.env.example` to `.env` (gitignored) and populate your development Firebase client keys. Keep `VITE_BACKEND_API_URL=http://localhost:8787` for local `npm run dev` with `wrangler dev`.

### Production Hosting & CI/CD Builds
Vite embeds `VITE_*` variables at build time during `npm run build`. In production, configure the following environment variables directly in your hosting/CI platform settings (Vercel, Netlify, Cloudflare Pages, or GitHub Actions — or use a strictly gitignored `.env.production`; **never** commit real secrets to Git):

```bash
VITE_FIREBASE_API_KEY="AIzaSy..."
VITE_FIREBASE_AUTH_DOMAIN="your-app.firebaseapp.com"
VITE_FIREBASE_PROJECT_ID="acca-master"
VITE_FIREBASE_STORAGE_BUCKET="your-app.appspot.com"
VITE_FIREBASE_MESSAGING_SENDER_ID="123456789012"
VITE_FIREBASE_APP_ID="1:123456789012:web:abcdef..."
VITE_BACKEND_API_URL="https://api.accamaster.com"
```

> [!IMPORTANT]
> `VITE_BACKEND_API_URL` **must** use `https://` for production builds. `src/services/apiClient.ts` validates this strictly at startup in production mode and throws a configuration error if it is missing, empty, malformed, or uses `http://`.

### Staging Firebase Isolation
No staging Firebase project is pre-configured in this repository (`.firebaserc` only maps `default` -> `acca-master`). In `backend/wrangler.toml`, `[env.staging.vars]` intentionally leaves `FIREBASE_PROJECT_ID` unset so staging deploys cannot target production Firestore or Firebase Auth. Before deploying `--env staging`:
1. Create a dedicated staging Firebase project (with Firebase Auth + Cloud Firestore enabled).
2. Deploy `firestore.rules` and `firestore.indexes.json` to that staging Firebase project.
3. Supply its project ID to the staging Worker (set `FIREBASE_PROJECT_ID` under `[env.staging.vars]` or pass `--var FIREBASE_PROJECT_ID:<staging-project-id>` at deploy time) along with staging service account credentials via `wrangler secret put FIREBASE_CLIENT_EMAIL --env staging` and `wrangler secret put FIREBASE_PRIVATE_KEY --env staging`.

---

## 3. Deploying to Firebase Hosting (Recommended Free Tier)

### Step 1: Install Firebase CLI
```bash
npm install -g firebase-tools
```

### Step 2: Login and Initialize
```bash
firebase login
firebase init hosting
```
- Select your Firebase Project.
- Specify public directory: `dist`.
- Configure as single-page app (rewrite all URLs to `/index.html`): `Yes`.
- Set up automatic builds and deploys with GitHub: Optional (`No`).

### Step 3: Deploy Firestore Security Rules & Indexes
```bash
firebase deploy --only firestore:rules,firestore:indexes
```

### Step 4: Build & Deploy Web Application
```bash
npm run build
firebase deploy --only hosting
```

---

## 4. Deploying to Vercel (One-Click / Free Tier)

1. Push your repository to GitHub.
2. In Vercel, click **"Add New Project"** and import the `ACCA-Master` repository.
3. Select **Vite** framework preset.
4. Set Build Command: `npm run build`.
5. Set Output Directory: `dist`.
6. Add all `VITE_FIREBASE_*` variables and the production HTTPS `VITE_BACKEND_API_URL` in the Vercel project settings (Build Environment Variables).
7. Click **Deploy**.

---

## 5. Deploying to Netlify

1. Link your GitHub repository in Netlify.
2. Set Build Command: `npm run build`.
3. Set Publish directory: `dist`.
4. Ensure single-page app routing is handled: create `public/_redirects`:
   ```text
   /*    /index.html   200
   ```
5. Deploy site.

---

## 6. Post-Deployment Verification Checklist

- [ ] Verify homepage loads cleanly over HTTPS.
- [ ] Test student registration and login flows.
- [ ] Test paper syllabus navigation (`/papers/fa1`).
- [ ] Attempt practice question submission and verify answer explanations.
- [ ] Complete timed mock examination and verify that the results diagnostic page displays obtained marks and pass/fail status.
- [ ] Log in with administrator account and verify `/admin` console controls.
