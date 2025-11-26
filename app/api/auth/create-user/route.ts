import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import User from "@/lib/models/User";

/**
 * Create User Endpoint
 * ⚠️ IMPORTANT: Remove or protect this endpoint in production!
 * This is only for initial setup to create the first admin user.
 */
export async function POST(request: NextRequest) {
  try {
    // Optional: Add a secret key check to protect this endpoint
    const secretKey = request.headers.get("x-setup-key");
    const expectedKey = process.env.SETUP_SECRET_KEY;

    if (expectedKey && secretKey !== expectedKey) {
      return NextResponse.json(
        { error: "Unauthorized - Invalid setup key" },
        { status: 401 }
      );
    }

    const body = await request.json();
    const { email, username, password } = body;

    // Validate input
    if (!email || !username || !password) {
      return NextResponse.json(
        { error: "Email, username, and password are required" },
        { status: 400 }
      );
    }

    if (password.length < 6) {
      return NextResponse.json(
        { error: "Password must be at least 6 characters long" },
        { status: 400 }
      );
    }

    // Connect to database
    await connectDB();

    // Check if user already exists
    const existingUser = await User.findOne({
      $or: [
        { email: email.toLowerCase() },
        { username: username.toLowerCase() },
      ],
    });

    if (existingUser) {
      return NextResponse.json(
        { error: "User with this email or username already exists" },
        { status: 400 }
      );
    }

    // Create new user (password will be automatically hashed by the model)
    const user = new User({
      email: email.toLowerCase().trim(),
      username: username.trim(),
      password: password,
    });

    await user.save();

    return NextResponse.json(
      {
        success: true,
        message: "User created successfully",
        user: {
          id: user._id,
          email: user.email,
          username: user.username,
        },
      },
      { status: 201 }
    );
  } catch (error: any) {
    console.error("Create user error:", error);

    // Handle mongoose validation errors
    if (error.name === "ValidationError") {
      const messages = Object.values(error.errors)
        .map((err: any) => err.message)
        .join(", ");
      return NextResponse.json({ error: messages }, { status: 400 });
    }

    // Handle duplicate key errors
    if (error.code === 11000) {
      return NextResponse.json(
        { error: "User with this email or username already exists" },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: "An error occurred while creating the user" },
      { status: 500 }
    );
  }
}
