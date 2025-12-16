import { NextResponse } from "next/server";
import { MongoClient, ObjectId } from "mongodb";

/**
 * Campaign Logs Route
 * POST: Receive logs from n8n webhook (saves to MongoDB)
 * GET: Fetch logs for frontend (from in-memory cache or MongoDB)
 */

// In-memory storage for active/streaming logs
// Format: { campaignId: { logs: string[], lastUpdated: Date, isComplete: boolean, completionMessage?: string } }
const logsStore: Record<
  string,
  {
    logs: string[];
    lastUpdated: Date;
    isComplete: boolean;
    completionMessage?: string;
  }
> = {};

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
    // Normalize log for comparison (trim whitespace)
    const normalized = log.trim();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      unique.push(log); // Keep original log (with original formatting)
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

    // Fetch all email logs for this campaign, sorted by timestamp
    // Note: campaignId in emailLogs is stored as string, so we compare as string
    const emailLogs = await emailLogsCollection
      .find({ campaignId: campaignId })
      .sort({ timeStamp: 1 }) // Sort by timestamp ascending
      .toArray();

    console.log(
      `📧 Fetched ${emailLogs.length} logs from emailLogs for campaign ${campaignId}`
    );

    // Format each email log as a JSON string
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

    // Note: campaignId in campaignSummaries is stored as string
    const summary = await summariesCollection.findOne({
      campaignId: campaignId,
    });

    if (!summary) {
      console.log(
        `📊 No summary found in campaignSummaries for campaign ${campaignId}`
      );
      return { isComplete: false };
    }

    console.log(
      `📊 Found summary for campaign ${campaignId}: status=${summary.status}, totalSent=${summary.totalEmailSent}`
    );

    // Format completion message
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

// Combine logs from emailLogs and campaignSummaries, then save to campaignLogs
async function combineAndSaveLogs(campaignId: string): Promise<void> {
  try {
    if (!process.env.MONGODB_URI || !process.env.MONGODB_DATABASE) {
      console.warn("MongoDB not configured, skipping log combination");
      return;
    }

    // Fetch logs from emailLogs
    const emailLogs = await fetchLogsFromEmailLogs(campaignId);

    // Fetch summary from campaignSummaries
    const summary = await fetchCampaignSummary(campaignId);

    // Combine logs
    const allLogs = [...emailLogs];
    if (summary.isComplete && summary.completionMessage) {
      allLogs.push(summary.completionMessage);
    }

    // Deduplicate and save to campaignLogs
    const uniqueLogs = deduplicateLogs(allLogs);

    const mongoClient = await getMongoClient();
    const db = mongoClient.db(process.env.MONGODB_DATABASE || "mailmind");
    const campaignLogsCollection = db.collection("campaignLogs");

    // Upsert to campaignLogs
    await campaignLogsCollection.updateOne(
      { campaignId: campaignId },
      {
        $set: {
          logs: uniqueLogs,
          isComplete: summary.isComplete,
          completionMessage: summary.completionMessage || null,
          lastUpdated: new Date(),
        },
      },
      { upsert: true }
    );

    // Update campaign status to 'completed' if campaign is complete
    if (summary.isComplete && ObjectId.isValid(campaignId)) {
      await db.collection("campaigns").updateOne(
        { _id: new ObjectId(campaignId) },
        {
          $set: {
            status: "completed",
          },
        }
      );
      console.log(
        `✅ Campaign ${campaignId} status updated to 'completed' (from combineAndSaveLogs)`
      );
    }

    console.log(
      `✅ Combined and saved ${uniqueLogs.length} logs for campaign ${campaignId}`
    );
  } catch (error) {
    console.error("Error combining and saving logs:", error);
  }
}

// Save logs to MongoDB
async function saveLogsToDatabase(
  campaignId: string,
  logs: string[],
  isComplete: boolean,
  completionMessage?: string
) {
  try {
    if (!process.env.MONGODB_URI || !process.env.MONGODB_DATABASE) {
      console.warn("MongoDB not configured, skipping database save");
      return;
    }

    const mongoClient = await getMongoClient();
    const db = mongoClient.db(process.env.MONGODB_DATABASE || "mailmind");
    const collection = db.collection("campaignLogs");

    // Deduplicate logs before saving to prevent duplicates
    const uniqueLogs = deduplicateLogs(logs);

    // Upsert: Update existing or create new document
    // First, try to get existing document
    const existing = await collection.findOne({ campaignId: campaignId });

    if (existing) {
      // Update existing: replace logs array completely (logs parameter already contains all logs)
      // Since we're passing all logs from logsStore, we should replace, not merge
      await collection.updateOne(
        { campaignId: campaignId },
        {
          $set: {
            logs: uniqueLogs, // Replace with deduplicated logs
            isComplete: isComplete,
            completionMessage: completionMessage || null,
            lastUpdated: new Date(),
          },
        }
      );
    } else {
      // Create new document
      await collection.insertOne({
        campaignId: campaignId,
        logs: uniqueLogs, // Save deduplicated logs
        isComplete: isComplete,
        completionMessage: completionMessage || null,
        lastUpdated: new Date(),
      });
    }

    // If campaign is complete, update campaign status to 'completed'
    if (isComplete && ObjectId.isValid(campaignId)) {
      await db.collection("campaigns").updateOne(
        { _id: new ObjectId(campaignId) },
        {
          $set: {
            status: "completed",
          },
        }
      );
      console.log(`✅ Campaign ${campaignId} status updated to 'completed'`);
    }
  } catch (error) {
    console.error("Failed to save logs to database:", error);
    // Don't throw - we still want to return success even if DB save fails
  }
}

// POST: Receive logs from n8n webhook
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  console.log(`📨 Received POST to /api/campaigns/${id}/logs`);

  try {
    if (!ObjectId.isValid(id)) {
      return NextResponse.json(
        { error: "Invalid campaign ID" },
        { status: 400 }
      );
    }

    const body = await request.json();
    console.log(`📦 Logs POST body:`, JSON.stringify(body, null, 2));

    // Check if this is a completion message
    // Support multiple formats including campaign statistics
    const isComplete =
      body.complete === true ||
      body.completed === true ||
      body.done === true ||
      body.status === "complete" ||
      body.status === "completed" ||
      body.status === "done" ||
      body.finished === true ||
      // Detect campaign statistics format (indicates completion)
      (body.Campaign_ID !== undefined &&
        body.Total_Emails_Sent !== undefined) ||
      (body.campaignId !== undefined && body.totalEmailsSent !== undefined);

    // Extract completion message if present
    let completionMessage =
      body.completionMessage ||
      body.completion ||
      body.message ||
      body.statusMessage;

    // If it's a campaign statistics format, create a completion message
    if (isComplete && !completionMessage) {
      if (body.Campaign_ID || body.campaignId) {
        const totalSent = body.Total_Emails_Sent || body.totalEmailsSent || 0;
        const startTime = body.Start_Time || body.startTime;
        const endTime = body.End_Time || body.endTime;
        const duration = body.Duration_Minutes || body.durationMinutes;

        // Format the completion message nicely
        let message = `✅ Campaign completed successfully!\n📧 Total emails sent: ${totalSent}`;

        if (startTime && endTime) {
          const start = new Date(startTime);
          const end = new Date(endTime);
          message += `\n⏰ Started: ${start.toLocaleString()}\n⏰ Ended: ${end.toLocaleString()}`;

          // Calculate duration if not provided
          if (duration === null || duration === undefined) {
            const diffMs = end.getTime() - start.getTime();
            const diffMins = Math.round(diffMs / 60000);
            if (diffMins > 0) {
              message += `\n⏱️ Duration: ${diffMins} minutes`;
            }
          }
        }

        if (duration !== null && duration !== undefined && duration > 0) {
          message += `\n⏱️ Duration: ${duration} minutes`;
        }

        completionMessage = message;
      }
    }

    // Extract log message(s) from request body
    let logMessages: string[] = [];

    // If it's a completion message with statistics, don't add raw JSON as log
    // The completion message will be added separately
    if (isComplete && (body.Campaign_ID || body.campaignId)) {
      // Don't add the statistics JSON as a log entry
      // The completion message will be added instead
      logMessages = [];
    } else if (typeof body === "string") {
      logMessages = [body];
    } else if (Array.isArray(body)) {
      logMessages = body.map((item: any) =>
        typeof item === "string" ? item : JSON.stringify(item)
      );
    } else if (body.message && !isComplete) {
      logMessages = [body.message];
    } else if (body.log) {
      logMessages = [body.log];
    } else if (body.logs && Array.isArray(body.logs)) {
      logMessages = body.logs;
    } else if (body.logs && typeof body.logs === "string") {
      logMessages = body.logs.split("\n").filter((line: string) => line.trim());
    } else if (!isComplete) {
      // Fallback: stringify the entire body (only if not a completion message)
      logMessages = [JSON.stringify(body, null, 2)];
    }

    // Initialize logs array for this campaign if it doesn't exist
    if (!logsStore[id]) {
      logsStore[id] = {
        logs: [],
        lastUpdated: new Date(),
        isComplete: false,
      };
    }

    // Append new logs (if any) - deduplicate to prevent duplicates during streaming
    if (logMessages.length > 0) {
      const existingLogsSet = new Set(
        logsStore[id].logs.map((log) => log.trim())
      );
      const newUniqueLogs = logMessages.filter((log) => {
        const normalized = log.trim();
        if (normalized && !existingLogsSet.has(normalized)) {
          existingLogsSet.add(normalized);
          return true;
        }
        return false;
      });

      if (newUniqueLogs.length > 0) {
        logsStore[id].logs.push(...newUniqueLogs);
      }
    }

    // Update completion status
    if (isComplete) {
      logsStore[id].isComplete = true;
      if (completionMessage) {
        logsStore[id].completionMessage = completionMessage;
        // Add completion message as the last log entry if not already added
        const existingLogsSet = new Set(
          logsStore[id].logs.map((log) => log.trim())
        );
        const normalizedCompletion = completionMessage.trim();
        if (
          normalizedCompletion &&
          !existingLogsSet.has(normalizedCompletion)
        ) {
          logsStore[id].logs.push(completionMessage);
        }
      } else if (logMessages.length > 0) {
        // If no explicit completion message but we have logs, use the last one
        logsStore[id].completionMessage = logMessages[logMessages.length - 1];
      } else {
        // Fallback completion message if none provided
        const fallbackMessage = "Campaign processing completed";
        logsStore[id].completionMessage = fallbackMessage;
        const existingLogsSet = new Set(
          logsStore[id].logs.map((log) => log.trim())
        );
        if (!existingLogsSet.has(fallbackMessage.trim())) {
          logsStore[id].logs.push(fallbackMessage);
        }
      }
    }

    logsStore[id].lastUpdated = new Date();

    // If campaign is complete, combine logs from emailLogs and campaignSummaries
    if (isComplete) {
      // Combine logs from database collections (async, don't wait)
      combineAndSaveLogs(id).catch((error) => {
        console.error("Background log combination failed:", error);
      });
    }

    // Save logs to MongoDB (async, don't wait)
    // Save all current logs, not just new ones
    if (logMessages.length > 0 || isComplete) {
      saveLogsToDatabase(
        id,
        logsStore[id].logs, // Save all logs
        logsStore[id].isComplete,
        logsStore[id].completionMessage
      ).catch((error) => {
        console.error("Background save to database failed:", error);
      });
    }

    // Keep only last 1000 logs per campaign to prevent memory issues
    if (logsStore[id].logs.length > 1000) {
      logsStore[id].logs = logsStore[id].logs.slice(-1000);
    }

    return NextResponse.json({
      success: true,
      message: "Logs received",
      logsCount: logsStore[id].logs.length,
    });
  } catch (error: any) {
    console.error("Logs POST Error:", error);
    return NextResponse.json(
      {
        error: "Failed to receive logs",
        message: error.message,
      },
      { status: 500 }
    );
  }
}

// GET: Fetch logs for frontend (from campaignLogs, or combine from emailLogs + campaignSummaries)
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

    // Always check campaignSummaries first to see if campaign is complete
    if (process.env.MONGODB_URI && process.env.MONGODB_DATABASE) {
      try {
        const mongoClient = await getMongoClient();
        const db = mongoClient.db(process.env.MONGODB_DATABASE || "mailmind");

        // Check if campaign is complete by looking at campaignSummaries
        const summary = await fetchCampaignSummary(id);

        // If campaign is complete, always fetch from emailLogs to get all logs
        if (summary.isComplete) {
          console.log(
            `✅ Campaign ${id} is complete, fetching all logs from emailLogs...`
          );

          // Fetch logs from emailLogs
          const emailLogs = await fetchLogsFromEmailLogs(id);
          console.log(
            `📧 Retrieved ${emailLogs.length} email logs for campaign ${id}`
          );

          // Combine logs with completion message
          const allLogs = [...emailLogs];
          if (summary.completionMessage) {
            allLogs.push(summary.completionMessage);
          }

          console.log(
            `📦 Combined ${allLogs.length} total logs (${emailLogs.length} emails + 1 completion message)`
          );

          // Save to campaignLogs for future use
          if (allLogs.length > 0) {
            const uniqueLogs = deduplicateLogs(allLogs);
            console.log(
              `💾 Saving ${uniqueLogs.length} unique logs to campaignLogs for campaign ${id}`
            );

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
              console.log(`✅ Campaign ${id} status updated to 'completed'`);
            }

            return NextResponse.json({
              logs: uniqueLogs,
              lastUpdated: new Date(),
              count: uniqueLogs.length,
              isComplete: true,
              completionMessage: summary.completionMessage || null,
            });
          } else {
            console.warn(
              `⚠️ No logs found for completed campaign ${id} - emailLogs returned empty`
            );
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
            lastUpdated: new Date(),
            count: uniqueLogs.length,
            isComplete: false,
            completionMessage: null,
          });
        }
      } catch (dbError) {
        console.error("Database fetch error:", dbError);
        // Fall through to check in-memory store
      }
    }

    // Also check in-memory store as fallback for active streaming (before saved to DB)
    if (logsStore[id]) {
      const logs = logsStore[id].logs || [];
      const lastUpdated = logsStore[id].lastUpdated || null;
      const isComplete = logsStore[id].isComplete || false;
      const completionMessage = logsStore[id].completionMessage || null;

      return NextResponse.json({
        logs,
        lastUpdated,
        count: logs.length,
        isComplete,
        completionMessage,
      });
    }

    // Return empty if nothing found
    return NextResponse.json({
      logs: [],
      lastUpdated: null,
      count: 0,
      isComplete: false,
      completionMessage: null,
    });
  } catch (error: any) {
    console.error("Logs GET Error:", error);
    return NextResponse.json(
      {
        error: "Failed to fetch logs",
        message: error.message,
      },
      { status: 500 }
    );
  }
}

// DELETE: Clear logs for a campaign (optional cleanup)
export async function DELETE(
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

    delete logsStore[id];

    return NextResponse.json({
      success: true,
      message: "Logs cleared",
    });
  } catch (error: any) {
    console.error("Logs DELETE Error:", error);
    return NextResponse.json(
      {
        error: "Failed to clear logs",
        message: error.message,
      },
      { status: 500 }
    );
  }
}
