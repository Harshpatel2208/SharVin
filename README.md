# SharVin B2B

SharVin connects retailers and wholesale suppliers for stock management, buying, live negotiation, dispatch, invoicing, and Khata settlement. The npm workspace contains a React and Vite web client and a shared Node.js, Express, Socket.io, Prisma, and PostgreSQL backend.

## Local setup

1. Install Node.js 22 with npm and start PostgreSQL. Create a local development database and a role with access to it.
2. Run `npm ci` from the repository root.
3. Configure a local `.env`. Set `DATABASE_URL` to the development database, `JWT_SECRET` and `OTP_SALT` to private values, and `FRONTEND_URL=http://localhost:5173`. See `server/src/config/env.ts` for production requirements. Enable Brevo or Razorpay only when you need to exercise those integrations.
4. Run `npm run prisma:generate`. Apply the checked-in migrations to the development database with `npm run prisma:migrate`.
5. In separate terminals, run `npm run dev:server` and `npm run dev:client`. Open `http://localhost:5173`. Vite proxies `/api` and `/socket.io` to port 5000.

## Root scripts

| Command | Purpose |
| --- | --- |
| `npm run dev:all` | Invokes the workspace development scripts through npm. The long-running server watcher can block the client launch, so use the two terminals above for concurrent development. |
| `npm run typecheck` | Runs TypeScript checks for both workspaces. |
| `npm run build` | Builds the server and client for production. |
| `npm run prisma:validate` | Validates the Prisma schema and its environment configuration. |

For deployment, inject production secrets through the hosting environment, use the exact HTTPS frontend origin, and apply reviewed migrations with `prisma migrate deploy`. The API exposes `/api/v1/health` and `/api/v1/health/ready` for operations checks.
