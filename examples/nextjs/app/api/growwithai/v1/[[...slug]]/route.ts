import { getNextHandlers } from "../../../../../lib/connector.mjs";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return getNextHandlers().GET(req);
}

export async function POST(req: Request) {
  return getNextHandlers().POST(req);
}

export async function PATCH(req: Request) {
  return getNextHandlers().PATCH(req);
}
