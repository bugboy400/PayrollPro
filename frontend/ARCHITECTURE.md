# Frontend source organization

The frontend remains a React + Vite application. Existing page locations, API client, authentication context, layouts, dependencies, and route behavior are retained.

## Main structure

- `src/App.jsx` is the small application route entry point.
- `src/routes/AppRoutes.jsx` contains the route table, redirects, and route-level page composition.
- `src/components/routing/RouteGuards.jsx` contains the shared authenticated and public-only route guards.
- `src/pages/auth/` contains authentication and setup pages.
- `src/pages/shared/` contains pages used across roles.
- `src/pages/admin/` contains administration pages.
- `src/api/`, `src/contexts/`, `src/layouts/`, and `src/lib/` retain their existing responsibilities.

All route paths, redirects, role checks, permission checks, and page components have been preserved. No new frontend dependency was added.
