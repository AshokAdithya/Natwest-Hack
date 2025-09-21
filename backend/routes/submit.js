// src/routes/evaluateSubmission.js
import express from "express";
import { execute } from "../config/snowflake.js";
import { v4 as uuidv4 } from "uuid";
import { GoogleGenerativeAI } from "@google/generative-ai";
import axios from "axios";
import pdfParse from "pdf-parse";

const router = express.Router();
const gemini = new GoogleGenerativeAI(process.env.LLM_KEY);

const embeddingModel = gemini.getGenerativeModel({
  model: "text-embedding-004",
});

// Threshold for automatic rejection
const MIN_TOTAL_SCORE = Number(process.env.MIN_TOTAL_SCORE) || 50;
const PLAGIARISM_THRESHOLD = Number(process.env.PLAGIARISM_THRESHOLD) || 0.8;

function cosineSimilarity(vecA, vecB) {
  const dot = vecA.reduce((sum, a, i) => sum + a * vecB[i], 0);
  const normA = Math.sqrt(vecA.reduce((sum, a) => sum + a * a, 0));
  const normB = Math.sqrt(vecB.reduce((sum, b) => sum + b * b, 0));
  return dot / (normA * normB);
}

function cleanText(text) {
  // Step 1: Normalize whitespace (remove extra spaces, tabs, newlines)
  let cleanedText = text.replace(/\s+/g, " ").trim();

  // Step 2: Remove common PDF artifacts (customize as needed)
  const patternsToRemove = [
    /Page \d+/gi, // Remove "Page 1", "Page 2", etc.
    /© \d{4}.*?$/gim, // Remove copyright notices
    /\b(Table of Contents|References|Appendix|Footer|Header)\b/gi, // Remove section titles
    /\d{1,2}\/\d{1,2}\/\d{2,4}/g, // Remove dates (e.g., 12/31/2023)
    /\b\d+\b/g, // Remove standalone numbers (e.g., page numbers)
  ];

  patternsToRemove.forEach((pattern) => {
    cleanedText = cleanedText.replace(pattern, "");
  });

  // Step 3: Truncate to a safe byte limit (e.g., 30,000 bytes) to avoid API errors
  const maxBytes = 30000;
  if (Buffer.byteLength(cleanedText, "utf8") > maxBytes) {
    cleanedText = Buffer.from(cleanedText).slice(0, maxBytes).toString("utf8");
    // Ensure we don't cut off mid-word
    const lastSpace = cleanedText.lastIndexOf(" ", maxBytes);
    if (lastSpace > 0) {
      cleanedText = cleanedText.slice(0, lastSpace);
    }
  }

  return cleanedText;
}

async function getReportText(url) {
  try {
    // Fetch the PDF from the cloud URL
    const response = await axios.get(url, {
      responseType: "arraybuffer", // Handle binary PDF data
    });

    // Parse the PDF
    const pdfBuffer = response.data;
    const data = await pdfParse(pdfBuffer);

    // Clean the extracted text
    const cleanedText = cleanText(data.text);
    console.log("Cleaned Text (first 100 chars):", cleanedText.slice(0, 100));
    console.log(
      "Cleaned Text Size:",
      Buffer.byteLength(cleanedText, "utf8"),
      "bytes"
    );

    return cleanedText;
  } catch (error) {
    console.error("Error extracting text from PDF:", error.message);
    throw error;
  }
}

async function getCodeTextFromGithub(repoUrl) {
  const parts = repoUrl.replace("https://github.com/", "").split("/");
  const owner = parts[0];
  const repo = parts[1];

  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/main?recursive=1`;
  const res = await fetch(apiUrl);
  if (!res.ok) throw new Error(`Failed to fetch repo tree: ${res.statusText}`);
  const data = await res.json();

  let allCode = "";
  for (const file of data.tree) {
    if (file.type === "blob" && /\.(js|py|java|ts)$/.test(file.path)) {
      const fileRes = await fetch(
        `https://raw.githubusercontent.com/${owner}/${repo}/main/${file.path}`
      );
      if (fileRes.ok) {
        const text = await fileRes.text();
        allCode += `\n// ${file.path}\n${text}`;
      }
    }
  }
  return allCode;
}

// Plagiarism report
router.post("/plagiarism/report", async (req, res) => {
  try {
    const { reportUrl } = req.body;
    if (!reportUrl)
      return res
        .status(400)
        .json({ ok: false, error: "submissionId and reportUrl required" });

    const reportText = await getReportText(reportUrl);
    const embeddingRes = await embeddingModel.embedContent(reportText);
    const newEmbedding = embeddingRes.embedding.values;

    const existing = await execute(
      `SELECT submission_id, report_embedding FROM project_submissions WHERE report_embedding IS NOT NULL`
    );

    let highestSimilarity = 0;
    let matchedSubmissionId = null;

    for (const row of existing) {
      const existingEmbedding = JSON.parse(row.REPORT_EMBEDDING);
      const similarity = cosineSimilarity(newEmbedding, existingEmbedding);
      if (similarity > highestSimilarity) {
        highestSimilarity = similarity;
        matchedSubmissionId = row.SUBMISSION_ID;
      }
    }

    let isPlagiarized = highestSimilarity >= PLAGIARISM_THRESHOLD;

    res.json({ ok: true, plagiarism_score: highestSimilarity, isPlagiarized });
  } catch (err) {
    console.error("Report plagiarism error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Plagiarism: Code
router.post("/plagiarism/code", async (req, res) => {
  try {
    const { codeRepoUrl } = req.body;
    if (!codeRepoUrl)
      return res
        .status(400)
        .json({ ok: false, error: "submissionId and codeRepoUrl required" });

    const codeText = await getCodeTextFromGithub(codeRepoUrl);
    const embeddingRes = await embeddingModel.embedContent(codeText);
    const codeEmbedding = embeddingRes.embedding.values;

    const existing = await execute(
      `SELECT submission_id, code_embedding FROM project_submissions WHERE code_embedding IS NOT NULL`
    );

    let highestSimilarity = 0;
    let matchedSubmissionId = null;

    for (const row of existing) {
      const existingEmbedding = JSON.parse(row.CODE_EMBEDDING);
      const similarity = cosineSimilarity(codeEmbedding, existingEmbedding);
      if (similarity > highestSimilarity) {
        highestSimilarity = similarity;
        matchedSubmissionId = row.SUBMISSION_ID;
      }
    }

    let isPlagiarized = highestSimilarity >= PLAGIARISM_THRESHOLD;

    res.json({ ok: true, plagiarism_score: highestSimilarity, isPlagiarized });
  } catch (err) {
    console.error("Code plagiarism error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post("/", async (req, res) => {
  try {
    const { studentId, problemId, codeRepoUrl, reportUrl, demoUrl } = req.body;

    if (!studentId || !problemId || !codeRepoUrl || !reportUrl || !demoUrl) {
      return res.status(400).json({
        ok: false,
        message:
          "Submission incomplete. Must include report, code repository, and demo.",
      });
    }

    const submissionId = uuidv4();

    const reportText = await getReportText(reportUrl);
    const reportEmbeddingRes = await embeddingModel.embedContent(reportText);
    const reportEmbedding = reportEmbeddingRes.embedding.values;

    const existing = await execute(
      `SELECT submission_id, report_embedding FROM project_submissions WHERE report_embedding IS NOT NULL`
    );

    let highestReportSimilarity = 0;
    let matchedSubmissionId = null;

    for (const row of existing) {
      const existingEmbedding = JSON.parse(row.REPORT_EMBEDDING);
      const similarity = cosineSimilarity(reportEmbedding, existingEmbedding);
      if (similarity > highestReportSimilarity) {
        highestReportSimilarity = similarity;
        matchedSubmissionId = row.SUBMISSION_ID;
      }
    }

    // 5️⃣ Determine plagiarism flag
    const reportPlagiarized = highestReportSimilarity >= PLAGIARISM_THRESHOLD;

    // --- 3️⃣ Code plagiarism ---
    const codeText = await getCodeTextFromGithub(codeRepoUrl);
    const codeEmbeddingRes = await embeddingModel.embedContent(codeText);
    const codeEmbedding = codeEmbeddingRes.embedding.values;

    const existingCodes = await execute(
      `SELECT submission_id, code_embedding FROM project_submissions WHERE submission_id != ? AND code_embedding IS NOT NULL`,
      [submissionId]
    );

    let highestCodeSimilarity = 0;
    let matchedCodeId = null;

    for (const row of existingCodes) {
      const existingEmbedding = JSON.parse(row.CODE_EMBEDDING);
      const similarity = cosineSimilarity(codeEmbedding, existingEmbedding);
      if (similarity > highestCodeSimilarity) {
        highestCodeSimilarity = similarity;
        matchedCodeId = row.SUBMISSION_ID;
      }
    }

    const codePlagiarized = highestCodeSimilarity >= PLAGIARISM_THRESHOLD;

    const plagiarismTypes = [];
    if (reportPlagiarized) plagiarismTypes.push("report");
    if (codePlagiarized) plagiarismTypes.push("code");

    var submissionStatus = plagiarismTypes.length > 0 ? "rejected" : "pending";

    // --- 4️⃣ Store submission in DB ---
    await execute(
      `INSERT INTO project_submissions 
      (submission_id, student_id, problem_id, code_repo_url, report_url, demo_url, submission_status, report_embedding, code_embedding)
      SELECT ?, ?, ?, ?, ?, ?, ?, TO_VARIANT(?), TO_VARIANT(?)`,
      [
        submissionId,
        studentId,
        problemId,
        codeRepoUrl,
        reportUrl,
        demoUrl,
        submissionStatus,
        JSON.stringify(reportEmbedding),
        JSON.stringify(codeEmbedding),
      ]
    );

    if (plagiarismTypes.length > 0) {
      const flagId = uuidv4();
      await execute(
        `INSERT INTO plagiarism_flags (flag_id, submission_id, similarity_score, matched_submission_id, type)
         SELECT ?, ?, ?, ?, TO_VARIANT(?)`,
        [
          flagId,
          submissionId,
          Math.max(highestReportSimilarity, highestCodeSimilarity),
          reportPlagiarized ? matchedReportId : matchedCodeId,
          JSON.stringify(plagiarismTypes),
        ]
      );

      return res.json({
        ok: true,
        submission_id: submissionId,
        submission_status: submissionStatus,
        plagiarism_detected: plagiarismTypes,
      });
    }

    // 2️⃣ Construct LLM prompt for evaluation
    const prompt = `
You are a strict academic project evaluator. A student submitted:
- Report: ${reportUrl}
- Code Repo: ${codeRepoUrl}
- Demo Video: ${demoUrl}

Evaluate using this rubric:
- Problem Understanding & Motivation (20%)
- Innovation & Novelty (20%)
- Technical Depth & Implementation (25%)
- Code Quality & Maintainability (15%)
- Documentation & Presentation (20%)

Return JSON strictly as:
{
  "problem_understanding_score": <float>,
  "novelty_score": <float>,
  "technical_depth_score": <float>,
  "code_quality_score": <float>,
  "documentation_score": <float>,
  "feedback": "<professor-style detailed feedback>"
}
`;

    // 3️⃣ Call Gemini LLM
    const model = gemini.getGenerativeModel({
      model: "gemini-2.5-flash",
      systemInstruction:
        "You are an academic project evaluator. Provide strict JSON output.",
      generationConfig: { responseMimeType: "application/json" },
    });

    const result = await model.generateContent(prompt);
    const evalJson = JSON.parse(result.response.text());

    console.log("HII2");

    // 4️⃣ Calculate total score
    const totalScore =
      evalJson.problem_understanding_score +
      evalJson.novelty_score +
      evalJson.technical_depth_score +
      evalJson.code_quality_score +
      evalJson.documentation_score;

    // 5️⃣ Determine submission status
    submissionStatus = totalScore < MIN_TOTAL_SCORE ? "rejected" : "evaluated";

    const evaluationId = uuidv4();
    const scoreId = uuidv4();
    const feedbackId = uuidv4();

    console.log("HII3");

    console.log(scoreId, submissionId, totalScore, JSON.stringify(evalJson));

    const rubricJson = {
      problem_understanding: evalJson.problem_understanding_score,
      novelty: evalJson.novelty_score,
      technical_depth: evalJson.technical_depth_score,
      code_quality: evalJson.code_quality_score,
      documentation: evalJson.documentation_score,
    };

    const rubricBreakdown = JSON.stringify(rubricJson);

    // 6️⃣ Save scores
    await execute(
      `INSERT INTO project_scores (score_id, submission_id, total_score, rubric_breakdown)
        SELECT ?, ?, ?, TO_VARIANT(?)
        `,
      [scoreId, submissionId, totalScore, rubricBreakdown]
    );

    console.log("HII4");

    // 7️⃣ Save feedback
    await execute(
      `INSERT INTO project_feedback (feedback_id, submission_id, feedback_text)
       SELECT ?, ?, ?`,
      [feedbackId, submissionId, evalJson.feedback]
    );

    console.log("HII5");

    // 8️⃣ Update submission status
    await execute(
      "UPDATE project_submissions SET submission_status=? WHERE submission_id=?",
      [submissionStatus, submissionId]
    );

    res.json({
      ok: true,
      evaluation_id: evaluationId,
      total_score: totalScore,
      submission_status: submissionStatus,
      breakdown: evalJson,
    });
  } catch (err) {
    console.error("Evaluation error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
