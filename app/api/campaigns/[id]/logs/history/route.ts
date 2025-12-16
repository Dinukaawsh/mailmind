import { NextResponse } from "next/server";
import { MongoClient, ObjectId } from "mongodb";

/**
 * Historical Campaign Logs Route
 * GET: Fetch historical logs from MongoDB database
 * Fetches from campaignLogs, or combines from emailLogs + campaignSummaries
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

// Deduplicate logs array while preserving order
function deduplicateLogs(logs: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const log of logs) {
    const normalized = log.trim();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      unique.push(log);
    }
  }

  return unique;
}

// Fetch logs from emailLogs collection and format them
async function fetchLogsFromEmailLogs(campaignId: string): Promise<string[]> {
  try {
    if (!process.env.MONGODB_URI || !process.env.MONGODB_DATABASE) {
      return [];
    }

    const mongoClient = await getMongoClient();
    const db = mongoClient.db(process.env.MONGODB_DATABASE || "mailmind");
    const emailLogsCollection = db.collection("emailLogs");

    const emailLogs = await emailLogsCollection
      .find({ campaignId: campaignId })
      .sort({ timeStamp: 1 })
      .toArray();

    const formattedLogs = emailLogs.map((log) => {
      return JSON.stringify({
        Email: log.email,
        Subject: log.subject,
        Body: log.body,
        Random_Delay_Used: log.randomDelay,
        Status: log.status,
        Sent_Timestamp: log.timeStamp,
        TrackingId: log.trackingId,
      });
    });

    return formattedLogs;
  } catch (error) {
    console.error("Error fetching logs from emailLogs:", error);
    return [];
  }
}

// Fetch completion summary from campaignSummaries collection
async function fetchCampaignSummary(
  campaignId: string
): Promise<{ isComplete: boolean; completionMessage?: string }> {
  try {
    if (!process.env.MONGODB_URI || !process.env.MONGODB_DATABASE) {
      return { isComplete: false };
    }

    const mongoClient = await getMongoClient();
    const db = mongoClient.db(process.env.MONGODB_DATABASE || "mailmind");
    const summariesCollection = db.collection("campaignSummaries");

    const summary = await summariesCollection.findOne({
      campaignId: campaignId,
    });

    if (!summary) {
      return { isComplete: false };
    }

    const totalSent = summary.totalEmailSent || "0";
    const startTime = summary.startTime;
    const endTime = summary.endTime;
    const duration = summary.duration;

    let message = `✅ Campaign completed successfully!\n📧 Total emails sent: ${totalSent}`;

    // Add start time if available
    if (startTime && startTime.trim() !== "") {
      try {
        const start = new Date(startTime);
        if (!isNaN(start.getTime())) {
          message += `\n⏰ Started: ${start.toLocaleString()}`;
        }
      } catch (e) {
        // Invalid date, skip
      }
    }

    // Add end time if available
    if (endTime && endTime.trim() !== "") {
      try {
        const end = new Date(endTime);
        if (!isNaN(end.getTime())) {
          message += `\n⏰ Ended: ${end.toLocaleString()}`;
        }
      } catch (e) {
        // Invalid date, skip
      }
    }

    // Calculate duration if we have both times and duration is not provided or invalid
    if (
      startTime &&
      startTime.trim() !== "" &&
      endTime &&
      endTime.trim() !== ""
    ) {
      try {
        const start = new Date(startTime);
        const end = new Date(endTime);
        if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
          if (
            !duration ||
            duration === "0" ||
            duration === "NaN" ||
            isNaN(Number(duration))
          ) {
            const diffMs = end.getTime() - start.getTime();
            const diffMins = Math.round(diffMs / 60000);
            if (diffMins > 0) {
              message += `\n⏱️ Duration: ${diffMins} minutes`;
            }
          }
        }
      } catch (e) {
        // Error calculating, skip
      }
    }

    // Add duration if provided and valid
    if (
      duration &&
      duration !== "0" &&
      duration !== "NaN" &&
      !isNaN(Number(duration))
    ) {
      const durationNum = Number(duration);
      if (durationNum > 0) {
        message += `\n⏱️ Duration: ${durationNum} minute${
          durationNum !== 1 ? "s" : ""
        }`;
      }
    }

    return {
      isComplete: summary.status === "Completed",
      completionMessage: message,
    };
  } catch (error) {
    console.error("Error fetching campaign summary:", error);
    return { isComplete: false };
  }
}

// GET: Fetch historical logs from database
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    if (!ObjectId.isValid(id)) {
      return NextResponse.json(
        { error: "Invalid campaign ID" },
        { status: 400 }
      );
    }

    if (!process.env.MONGODB_URI || !process.env.MONGODB_DATABASE) {
      return NextResponse.json(
        {
          error: "MongoDB configuration missing",
          logs: [],
          isComplete: false,
        },
        { status: 200 } // Return empty logs instead of error
      );
    }

    const mongoClient = await getMongoClient();
    const db = mongoClient.db(process.env.MONGODB_DATABASE || "mailmind");

    // Always check campaignSummaries first to see if campaign is complete
    const summary = await fetchCampaignSummary(id);

    // If campaign is complete, always fetch from emailLogs to get all logs
    if (summary.isComplete) {
      console.log(
        `✅ Historical: Campaign ${id} is complete, fetching all logs from emailLogs...`
      );

      // Fetch logs from emailLogs
      const emailLogs = await fetchLogsFromEmailLogs(id);

      // Combine logs with completion message
      const allLogs = [...emailLogs];
      if (summary.completionMessage) {
        allLogs.push(summary.completionMessage);
      }

      // Save to campaignLogs for future use
      if (allLogs.length > 0) {
        const uniqueLogs = deduplicateLogs(allLogs);
        const campaignLogsCollection = db.collection("campaignLogs");
        await campaignLogsCollection.updateOne(
          { campaignId: id },
          {
            $set: {
              logs: uniqueLogs,
              isComplete: true,
              completionMessage: summary.completionMessage || null,
              lastUpdated: new Date(),
            },
          },
          { upsert: true }
        );

        // Update campaign status to 'completed' in campaigns collection
        if (ObjectId.isValid(id)) {
          await db.collection("campaigns").updateOne(
            { _id: new ObjectId(id) },
            {
              $set: {
                status: "completed",
              },
            }
          );
          console.log(
            `✅ Campaign ${id} status updated to 'completed' (from history)`
          );
        }

        return NextResponse.json({
          logs: uniqueLogs,
          isComplete: true,
          completionMessage: summary.completionMessage || null,
          count: uniqueLogs.length,
          lastUpdated: new Date(),
        });
      }
    }

    // If not complete, fetch from emailLogs to get latest logs (webhook saves directly to emailLogs)
    // Also check campaignLogs and merge to ensure we have all logs
    const emailLogs = await fetchLogsFromEmailLogs(id);
    const campaignLogsCollection = db.collection("campaignLogs");
    const logDocument = await campaignLogsCollection.findOne({
      campaignId: id,
    });

    // Merge logs from emailLogs and campaignLogs (if exists)
    let allLogs = [...emailLogs];
    if (logDocument && logDocument.logs && logDocument.logs.length > 0) {
      // Merge: add logs from campaignLogs that aren't in emailLogs
      const emailLogsSet = new Set(emailLogs.map((log) => log.trim()));
      const additionalLogs = logDocument.logs.filter(
        (log: string) => !emailLogsSet.has(log.trim())
      );
      allLogs = [...emailLogs, ...additionalLogs];
    }

    // Deduplicate and save to campaignLogs
    if (allLogs.length > 0) {
      const uniqueLogs = deduplicateLogs(allLogs);

      // Update campaignLogs with merged logs
      await campaignLogsCollection.updateOne(
        { campaignId: id },
        {
          $set: {
            logs: uniqueLogs,
            isComplete: false,
            completionMessage: null,
            lastUpdated: new Date(),
          },
        },
        { upsert: true }
      );

      return NextResponse.json({
        logs: uniqueLogs,
        isComplete: false,
        completionMessage: null,
        count: uniqueLogs.length,
        lastUpdated: new Date(),
      });
    }

    // Return empty if nothing found
    return NextResponse.json({
      logs: [],
      isComplete: false,
      completionMessage: null,
      count: 0,
      lastUpdated: null,
    });
  } catch (error: any) {
    console.error("Historical Logs GET Error:", error);
    return NextResponse.json(
      {
        error: "Failed to fetch historical logs",
        message: error.message,
        logs: [],
        isComplete: false,
      },
      { status: 500 }
    );
  }
}
