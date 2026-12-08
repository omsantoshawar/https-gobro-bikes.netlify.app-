# https-gobro-bikes.netlify.app-

# GO BRO

GO BRO is a bike rental and sharing marketplace. Riders can browse bikes, while owners can create listings and manage booking requests.

## Features

- Browse and filter bike listings
- Create customer or bike-owner accounts
- Sign in with Supabase email and password
- Keep the signed-in session across page refreshes
- Create profiles for authenticated users
- Manage bike listings and booking requests

## Tech stack

- HTML, CSS, and JavaScript
- Supabase Auth and database
- Netlify for static hosting

## Supabase setup

1. Create or select a Supabase project.
2. In `ridehive-config.js`, set `supabaseUrl` to the project URL and `supabaseAnonKey` to its publishable key or legacy anon key.
3. In Supabase, enable email sign-in and configure the Site URL and Redirect URLs for your deployed website.
4. For a new database, run `supabase/schema.sql`, then the files in `supabase/migrations/` in filename order, then `supabase/auth-profile-setup.sql`.
5. For an existing database, review its schema and policies before applying SQL. Run only the setup or migrations it still needs.

Email confirmation may be required before a new account can sign in.

## Deploy to Netlify

Deploy the website folder containing `index.html`, `cloud.js`, and `ridehive-config.js`. This is a static site and does not need a build command.

Booking and payment actions may also require their Supabase Edge Functions to be deployed.

## Security

Use only a Supabase publishable key or legacy anon key in browser code. Never put a service-role key, database password, or other secret in `ridehive-config.js` or a public GitHub repository. Protect database access with Row Level Security (RLS).
