import * as Sentry from "@sentry/cloudflare";

const ERROR_HEADER_NAME = "x-proxy-error";

const HOP_HEADER_BLACKLIST = new Set([
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "x-forwarded-port",
]);

// Tracing context from our own infrastructure. Upstreams are arbitrary
// user-supplied URLs, so none of this should leave Cloudflare.
const TRACE_HEADER_BLACKLIST = new Set([
  "sentry-trace",
  "baggage",
  "traceparent",
  "tracestate",
]);

// Upstream hostname -> env binding name. Hosts in this map are reached via a
// service binding so traffic stays on Cloudflare's network; anything else
// falls back to a public fetch().
const SERVICE_BINDINGS = {
  "fivem.tickets-v2.workers.dev": "FIVEM",
  "guild-lookup-worker.tickets-v2.workers.dev": "GUILDLOOKUP",
  "bloxlink.tickets-v2.workers.dev": "BLOXLINK",
  "melonly.tickets-v2.workers.dev": "MELONLY",
};

function errorResponse(status, message) {
  return new Response(message, {
    status,
    statusText: message,
    headers: { [ERROR_HEADER_NAME]: message },
  });
}

function sanitiseHeaders(request, env) {
  const headers = new Headers();
  const clientIp = request.headers.get("Cf-Connecting-Ip");
  // The proxy's own credential must never reach the upstream: any user can
  // point an integration at a server they control and read it.
  const authHeader = env.PROXY_AUTH_HEADER.toLowerCase();

  for (const [key, value] of request.headers.entries()) {
    const name = key.toLowerCase();
    if (name === authHeader) continue;
    if (name.startsWith("cf-") || HOP_HEADER_BLACKLIST.has(name)) continue;
    if (TRACE_HEADER_BLACKLIST.has(name)) continue;
    if (clientIp !== null && value.includes(clientIp)) continue;
    headers.append(name, value);
  }

  return headers;
}

async function buildRequestInit(request, env) {
  const hasBody = request.method !== "HEAD" && request.method !== "GET";
  return {
    method: request.method,
    headers: sanitiseHeaders(request, env),
    body: hasBody ? await request.arrayBuffer() : undefined,
  };
}

async function handleRequest(request, env) {
  if (request.headers.get(env.PROXY_AUTH_HEADER) !== env.PROXY_AUTH_KEY) {
    return errorResponse(401, "Missing auth key");
  }

  const incomingUrl = new URL(request.url);
  let proxyUrl;
  try {
    proxyUrl = new URL(incomingUrl.searchParams.get("url"));
  } catch {
    return errorResponse(400, "Invalid URL");
  }

  console.log(`Proxying request to ${proxyUrl}`);

  const init = await buildRequestInit(request, env);
  const bindingName = SERVICE_BINDINGS[proxyUrl.host];
  if (bindingName) {
    console.log(`Proxying via service binding ${bindingName}`);
    return env[bindingName].fetch(proxyUrl, init);
  }

  return fetch(proxyUrl, init);
}

export default Sentry.withSentry(
  (env) => ({
    dsn: env.SENTRY_DSN,
    tracesSampleRate: 1.0,
    sendDefaultPii: true,
    // The SDK instruments fetch() and would otherwise attach sentry-trace and
    // baggage to every outbound request, i.e. to user-controlled servers.
    tracePropagationTargets: [],
  }),
  {
    async fetch(request, env) {
      return handleRequest(request, env);
    },
  },
);
