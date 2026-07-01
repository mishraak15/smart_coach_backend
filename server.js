import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import cors from "cors";
import { MongoClient } from "mongodb";

// Load environment variables
dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json());

// Resolve paths for ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// MongoDB setup
let mongoClient = null;
let db = null;
let questionsCollection = null;
let isMongoConnected = false;

async function connectToMongo() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("CRITICAL: MONGODB_URI environment variable is not defined!");
    return;
  }
  try {
    mongoClient = new MongoClient(uri);
    await mongoClient.connect();
    db = mongoClient.db();
    questionsCollection = db.collection("cgl_prev_year_questions");
    isMongoConnected = true;
    console.log("Connected to MongoDB successfully!");
  } catch (error) {
    console.error("Failed to connect to MongoDB:", error);
    isMongoConnected = false;
  }
}

// Initialize Gemini client lazily to avoid crashes if API key is missing
let aiClient = null;
function getGeminiClient() {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY environment variable is not defined in Secrets panel."
      );
    }
    aiClient = new GoogleGenAI({
      apiKey: apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

// Helper function to escape regex special characters
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- API ROUTES ---

// 1. Get Categories and Subjects list
app.get("/api/categories", async (req, res) => {
  try {
    if (!isMongoConnected || !questionsCollection) {
      return res.status(503).json({
        error: "Database not connected. Please verify your MONGODB_URI.",
      });
    }

    const subjectsMap = await questionsCollection
      .aggregate([
        {
          $group: {
            _id: "$subject",
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            subject: "$_id",
            count: 1,
          },
        },
        { $sort: { count: -1 } },
      ])
      .toArray();

    res.json(subjectsMap);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/:category/topics", async (req, res) => {
  let { category } = req.params;
  try {
    if (!isMongoConnected || !questionsCollection) {
      return res.status(503).json({
        error: "Database not connected. Please verify your MONGODB_URI.",
      });
    }

    const results = await questionsCollection
      .aggregate([
        {
          $match: { subject: category },
        },
        {
          $group: {
            _id: "$topic",
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            topic: "$_id",
            count: 1,
          },
        },
      ])
      .toArray();
    res.json(results);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 2. Fetch a set of 10 questions for a chosen category (subject & optional topic)
app.get("/api/questions", async (req, res) => {
  try {
    const { subject, topic } = req.query;
    
    // Log incoming request for debugging
    console.log("GET /api/questions - subject:", subject, "topic:", topic);
    
    if (!subject) {
      return res.status(400).json({ error: "Subject is required" });
    }

    if (!isMongoConnected || !questionsCollection) {
      return res.status(503).json({
        error: "Database not connected. Please verify your MONGODB_URI.",
      });
    }

    // Escape regex special characters to prevent regex injection
    const escapedSubject = escapeRegex(subject);
    const query = { subject: { $regex: new RegExp(`^${escapedSubject}$`, "i") } };
    
    if (topic) {
      const escapedTopic = escapeRegex(topic);
      query.topic = { $regex: new RegExp(`^${escapedTopic}$`, "i") };
    }

    console.log("MongoDB query:", JSON.stringify(query));
    
    const filtered = await questionsCollection.find(query).toArray();
    
    console.log("Found", filtered.length, "questions");

    if (filtered.length === 0) {
      return res.status(404).json({
        error: `No questions found in MongoDB for the chosen criteria.`,
      });
    }

    // Shuffle questions and select up to 10
    const shuffled = [...filtered].sort(() => 0.5 - Math.random());
    const selected = shuffled.slice(0, 10);

    res.json({ questions: selected, totalAvailable: filtered.length });
  } catch (error) {
    console.error("Error in /api/questions:", error);
    res.status(500).json({ error: error.message });
  }
});

// 3. Add a new question to the database (Real CRUD!)
app.post("/api/questions", async (req, res) => {
  try {
    const {
      question,
      options,
      correctOption,
      subject,
      topic,
      subtopic,
      year,
      exam,
      shift,
      difficulty,
      explanation,
    } = req.body;

    // Validation
    if (
      !question ||
      !options ||
      !correctOption ||
      !subject ||
      !topic ||
      !subtopic
    ) {
      return res
        .status(400)
        .json({ error: "Missing required fields in question data." });
    }

    if (!Array.isArray(options) || options.length < 2) {
      return res
        .status(400)
        .json({ error: "Options must be an array with at least 2 choices." });
    }

    if (!options.includes(correctOption)) {
      return res
        .status(400)
        .json({ error: "Correct option must be one of the provided options." });
    }

    if (!isMongoConnected || !questionsCollection) {
      return res.status(503).json({
        error: "Database not connected. Please verify your MONGODB_URI.",
      });
    }

    // Determine next numeric ID
    const lastQuestion = await questionsCollection
      .find({})
      .sort({ id: -1 })
      .limit(1)
      .toArray();
    let nextId = 1;
    if (lastQuestion && lastQuestion.length > 0) {
      nextId = (lastQuestion[0].id || 0) + 1;
    }

    const newQuestion = {
      id: nextId,
      question,
      options,
      correctOption,
      subject,
      topic,
      subtopic,
      year: Number(year) || new Date().getFullYear(),
      exam: exam || "Custom Exam",
      shift: shift || "Shift 1",
      difficulty: difficulty || "Medium",
      explanation: explanation || "No explanation provided.",
    };

    await questionsCollection.insertOne(newQuestion);
    res.status(201).json({
      message: "Question successfully added to MongoDB!",
      question: newQuestion,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 4. Analyze test weaknesses using Gemini
app.post("/api/analyze-weaknesses", async (req, res) => {
  try {
    const { subject, topic, responses, totalQuestions, score, elapsedSeconds } =
      req.body;

    if (!responses || !subject) {
      return res
        .status(400)
        .json({ error: "Invalid test performance payload received." });
    }

    // Try to get Gemini client - if it throws (due to missing key), we handle gracefully below
    let ai;
    try {
      ai = getGeminiClient();
    } catch (err) {
      // Return a fallback study analysis if the API key is not set
      console.warn("Gemini Client initialization failed:", err.message);
      return res.json({
        insights: `Your test has been analyzed! You scored ${score}/${totalQuestions} in ${subject}${
          topic ? ` (${topic})` : ""
        }. (Note: Setup your GEMINI_API_KEY in the Secrets panel to unlock full AI-powered deep conceptual diagnostics!).`,
        learningTips: [
          {
            area: "General Performance Review",
            description: `You solved the quiz in ${Math.round(
              elapsedSeconds
            )} seconds with an accuracy of ${Math.round(
              (score / totalQuestions) * 100
            )}%.`,
            actionableStep:
              "Go through the step-by-step explanations for each question you missed to clarify any recurring mistakes.",
          },
          {
            area: "Subject Focus",
            description: `Your exam subject was ${subject}. Reviewing core definitions under this subject will help boost memory.`,
            actionableStep:
              "Select the specific weak topics listed in the performance dashboard and take 10-question focused quizzes.",
          },
        ],
        recommendedFocus:
          "Continue practicing targeted tests and review formulas or grammar rules daily.",
      });
    }

    // Prepare detailed performance log for the prompt
    const performanceLog = responses
      .map((r) => {
        return `Question: "${r.questionText}"\nTopic: ${r.topic} | Subtopic: ${
          r.subtopic
        }\nSelected Answer: "${
          r.selectedOption || "Skipped"
        }" | Correct Answer: "${r.correctOption}"\nCorrect: ${
          r.isCorrect ? "Yes" : "No"
        }\nTime spent on this question: ${r.timeSpentSeconds} seconds.\n---`;
      })
      .join("\n");

    const prompt = `You are an elite academic coach and learning expert. Analyze this student's exam performance and generate a targeted, motivating diagnostic analysis and learning roadmap.

Student Information:
- Subject: ${subject}
- Category/Topic Filter: ${topic || "All Topics"}
- Test Score: ${score} out of ${totalQuestions}
- Total Duration: ${Math.round(elapsedSeconds)} seconds

Detailed Performance Log:
${performanceLog}

Provide:
1. Deep conceptual insights (why they are struggling in certain topics, how they are utilizing time, and clear praise for their correct answers).
2. Bulleted actionable learning tips with a specific concept focus, explanation of why they failed it, and a mnemonic/formula/rule they should practice.
3. The absolute single most important topic or subtopic they should practice right now.`;

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            insights: {
              type: Type.STRING,
              description:
                "A motivating, helpful analysis of the student's strengths and core conceptual mistakes, in clear human paragraphs.",
            },
            learningTips: {
              type: Type.ARRAY,
              description: "Actionable focus items for weak areas.",
              items: {
                type: Type.OBJECT,
                properties: {
                  area: {
                    type: Type.STRING,
                    description:
                      "The weak topic or subtopic area (e.g. 'One Word Substitution', 'Algebraic Identities').",
                  },
                  description: {
                    type: Type.STRING,
                    description: "Detailed explanation of the concept gap.",
                  },
                  actionableStep: {
                    type: Type.STRING,
                    description:
                      "A concrete, quick tip, study rule, or mnemonic they can apply right now.",
                  },
                },
                required: ["area", "description", "actionableStep"],
              },
            },
            recommendedFocus: {
              type: Type.STRING,
              description:
                "The primary focus recommendation for their next study session.",
            },
          },
          required: ["insights", "learningTips", "recommendedFocus"],
        },
      },
    });

    const outputText = response.text;
    if (!outputText) {
      throw new Error("Empty response from Gemini API.");
    }

    res.json(JSON.parse(outputText.trim()));
  } catch (error) {
    console.error("Gemini Error:", error);
    res.status(500).json({
      error:
        error.message || "An unexpected error occurred during AI analysis.",
    });
  }
});

app.post("/api/generate-explanation", async (req, res) => {
  try {
    const { question, options, correctOption, subject, topic, subtopic } =
      req.body;

    if (!question) {
      return res
        .status(400)
        .json({ error: "Please enter a question description first." });
    }
    if (!correctOption) {
      return res
        .status(400)
        .json({
          error:
            "Please configure answer options and specify the correct option first.",
        });
    }

    let ai;
    try {
      ai = getGeminiClient();
    } catch (err) {
      console.warn("Gemini Client initialization failed:", err.message);
      return res.json({
        explanation: `Fallback Explanation: The correct answer is "${correctOption}". (Configure GEMINI_API_KEY in secrets to get AI-generated conceptual explanations!)`,
      });
    }

    const prompt = `You are an elite academic coach and subject matter expert. Provide a concise, clear explanation for the following exam question.
The explanation MUST be complete but strictly within 60 words max. Do not exceed 60 words.

Subject: ${subject || "General"}
Topic/Subtopic: ${topic || ""}${subtopic ? ` / ${subtopic}` : ""}
Question: "${question}"
Options:
${
  options && Array.isArray(options)
    ? options
        .map((opt, idx) => `${String.fromCharCode(65 + idx)}. ${opt}`)
        .join("\n")
    : "None"
}
Correct Option: "${correctOption}"

Your response must be a single short paragraph containing only the conceptual explanation (maximum 60 words).`;

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
    });

    const outputText = response.text;
    if (!outputText) {
      throw new Error("Empty response from Gemini API.");
    }

    res.json({ explanation: outputText.trim() });
  } catch (error) {
    console.error("Gemini Error:", error);
    res
      .status(500)
      .json({
        error:
          error.message ||
          "An unexpected error occurred during explanation generation.",
      });
  }
});

// --- FRONTEND STATIC SERVING (FOR PREVIEW ENGINES) ---
const distPath = path.join(__dirname, "../dist");
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  app.get("*", (req, res) => {
    res.sendFile(path.join(distPath, "index.html"));
  });
} else {
  const frontendDistPath = path.join(__dirname, "../frontend/dist");
  if (fs.existsSync(frontendDistPath)) {
    app.use(express.static(frontendDistPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(frontendDistPath, "index.html"));
    });
  }
}

async function startServer() {
  await connectToMongo();

  app.listen(PORT, () => {
    console.log(`Express server listening on port ${PORT}`);
  });
}

startServer();

