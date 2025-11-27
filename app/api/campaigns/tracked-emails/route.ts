import { NextResponse } from "next/server";
import { MongoClient } from "mongodb";

/**
 * Tracked Emails API
 * GET: Fetch count of tracked emails grouped by campaign ID
 */

let client: MongoClient | null = null;

async function getMongoClient() {
  if (!client) {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
      throw new Error("MONGODB_URI environment variable is not set");
    }
    client = new MongoClient(uri);
    await client.connect();
  }
  return client;
}

// GET: Fetch tracked emails count for all campaigns
export async function GET() {
  try {
    if (!process.env.MONGODB_URI || !process.env.MONGODB_DATABASE) {
      return NextResponse.json(
        {
          error:
            "MongoDB configuration missing. Please set MONGODB_URI and MONGODB_DATABASE.",
        },
        { status: 500 }
      );
    }

    const mongoClient = await getMongoClient();
    const db = mongoClient.db(process.env.MONGODB_DATABASE || "mailmind");
    const trackedEmailsCollection = db.collection("trackedEmails");

    // Aggregate to count documents by campaignId
    const counts = await trackedEmailsCollection
      .aggregate([
        {
          $group: {
            _id: "$campaignId",
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            campaignId: "$_id",
            count: 1,
            _id: 0,
          },
        },
      ])
      .toArray();

    // Convert array to object for easy lookup: { campaignId: count }
    const countsMap: Record<string, number> = {};
    counts.forEach((item) => {
      if (item.campaignId) {
        countsMap[item.campaignId] = item.count;
      }
    });

    return NextResponse.json(countsMap);
  } catch (error: any) {
    console.error("Error fetching tracked emails count:", error);
    return NextResponse.json(
      {
        error: "Failed to fetch tracked emails count",
        message: error.message,
      },
      { status: 500 }
    );
  }
}
