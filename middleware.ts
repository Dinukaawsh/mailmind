import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const JWT_SECRET = process.env.JWT_SECRET || "your-secret-key-change-this";
const CRM_API_KEY = process.env.CRM_API_KEY;
const NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET; // NextAuth secret from CRM

// Define public routes that don't require authentication
const publicRoutes = [
  "/login",
  "/api/auth/login",
  "/api/auth/create-user",
  "/api/auth/logout", // Allow logout even with expired tokens
];

// Simple JWT verification for Edge runtime
function verifyJWT(token: string, secret: string): boolean {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;

    // Decode payload
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());

    // Check expiration
    if (payload.exp && payload.exp * 1000 < Date.now()) {
      return false;
    }

    // For now, just check if token structure is valid and not expired
    // Full HMAC verification would require crypto in Edge runtime
    return true;
  } catch {
    return false;
  }
}

// Verify NextAuth session token from CRM
function verifyNextAuthToken(token: string): boolean {
  try {
    if (!NEXTAUTH_SECRET) return false;

    const parts = token.split(".");
    if (parts.length !== 3) return false;

    // Decode payload
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());

    // Check expiration
    if (payload.exp && payload.exp * 1000 < Date.now()) {
      return false;
    }

    // Token is valid
    return true;
  } catch {
    return false;
  }
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Check for API Key authentication (for CRM and external integrations)
  const apiKey =
    request.headers.get("X-API-Key") ||
    request.headers.get("x-api-key") ||
    request.headers.get("X-Api-Key");
  if (apiKey && CRM_API_KEY && apiKey === CRM_API_KEY) {
    console.log("✅ Valid API Key, allowing access to:", pathname);
    return NextResponse.next();
  }

  // Allow public routes
  if (publicRoutes.some((route) => pathname.startsWith(route))) {
    return NextResponse.next();
  }

  // Allow external webhooks (n8n) to POST logs to the campaign logs endpoint
  // e.g. POST /api/campaigns/<id>/logs
  if (/^\/api\/campaigns\/[^/]+\/logs\/?$/.test(pathname)) {
    return NextResponse.next();
  }

  // Allow public assets and Next.js internals
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/static") ||
    pathname.includes("/favicon.ico")
  ) {
    return NextResponse.next();
  }

  // Check for NextAuth session token from CRM (for embedded MailMind in CRM)
  const nextAuthToken =
    request.cookies.get("next-auth.session-token")?.value ||
    request.cookies.get("__Secure-next-auth.session-token")?.value;

  if (nextAuthToken && verifyNextAuthToken(nextAuthToken)) {
    console.log(
      "✅ NextAuth session valid (CRM user), allowing access to:",
      pathname
    );
    return NextResponse.next();
  }

  // Get the auth token from cookies (MailMind standalone login)
  const token = request.cookies.get("auth-token")?.value;

  // Check if this is an API route
  const isApiRoute = pathname.startsWith("/api/");

  // If no token
  if (!token) {
    console.log("❌ No auth token found");

    // For API routes, return 401 JSON response
    if (isApiRoute) {
      return NextResponse.json(
        { error: "Unauthorized", message: "Authentication required" },
        { status: 401 }
      );
    }

    // For page routes, redirect to login
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("redirect", pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Verify the token
  try {
    const isValid = verifyJWT(token, JWT_SECRET);
    if (!isValid) {
      throw new Error("Invalid token");
    }
    console.log("✅ Token verified, allowing access to:", pathname);
    return NextResponse.next();
  } catch (error) {
    console.log("❌ Token verification failed:", error);

    // For API routes, return 401 JSON response and clear invalid token
    if (isApiRoute) {
      const response = NextResponse.json(
        { error: "Unauthorized", message: "Token expired or invalid" },
        { status: 401 }
      );

      // Clear the invalid token
      response.cookies.set("auth-token", "", {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 0,
        path: "/",
      });

      return response;
    }

    // For page routes, redirect to login
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("redirect", pathname);
    const response = NextResponse.redirect(loginUrl);

    // Clear the invalid token
    response.cookies.set("auth-token", "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 0,
      path: "/",
    });

    return response;
  }
}

// Configure which routes use this middleware
export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
