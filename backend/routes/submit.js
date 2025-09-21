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

    return cleanedText;
  } catch (error) {
    console.error("Error extracting text from PDF:", error.message);
    throw error;
  }
}

// ----------- Code Plagiarism ----------- //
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

// ------------------ Plagiarism ------------------ //
const checkPlagiarism = async (embedding, column, submissionId = null) => {
  const query = submissionId
    ? `SELECT submission_id, ${column} FROM project_submissions WHERE submission_status NOT IN (?, ?) AND ${column} IS NOT NULL AND submission_id != ?`
    : `SELECT submission_id, ${column} FROM project_submissions WHERE submission_status NOT IN (?, ?) AND ${column} IS NOT NULL`;

  // Execute the query with parameters
  const existing = await execute(
    query,
    submissionId
      ? ["rejected", "pending", submissionId]
      : ["rejected", "pending"]
  );
  let highest = 0,
    matchedId = null;

  for (const row of existing) {
    const existingEmbedding = JSON.parse(row[column.toUpperCase()]);
    const similarity = cosineSimilarity(embedding, existingEmbedding);
    if (similarity > highest) {
      highest = similarity;
      matchedId = row.SUBMISSION_ID;
    }
  }
  return {
    highestSimilarity: highest,
    matchedSubmissionId: matchedId,
    plagiarized: highest >= PLAGIARISM_THRESHOLD,
  };
};

// ------------------ LLM Evaluation ------------------ //
const evaluateWithLLM = async (reportUrl, codeRepoUrl, demoUrl) => {
  const prompt = `
You are a strict academic project evaluator. A student submitted:
- Report: ${reportUrl}
- Code Repo: ${codeRepoUrl}
- Demo Video: ${demoUrl}

Evaluate using this rubric (each item must be scored within its weight allocation, for a total of 100 points):
- Problem Understanding & Motivation (0-20)
- Innovation & Novelty (0-20)
- Technical Depth & Implementation (0-25)
- Code Quality & Maintainability (0-15)
- Documentation & Presentation (0-20)

Return JSON strictly as:
{
  "rubric": {
    "problem_understanding_score": <float between 0 and 20>,
    "novelty_score": <float between 0 and 20>,
    "technical_depth_score": <float between 0 and 25>,
    "code_quality_score": <float between 0 and 15>,
    "documentation_score": <float between 0 and 20>
  },
  "feedback": "<professor-style detailed feedback>"
}

Ensure that the sum of rubric scores is always ≤ 100.
`;

  const model = gemini.getGenerativeModel({
    model: "gemini-2.5-flash",
    systemInstruction:
      "You are an academic project evaluator. Provide strict JSON output.",
    generationConfig: { responseMimeType: "application/json" },
  });

  const result = await model.generateContent(prompt);
  return JSON.parse(result.response.text());
};

// Plagiarism endpoints
router.post("/plagiarism/report", async (req, res) => {
  try {
    if (!req.body.reportUrl)
      return res.status(400).json({ ok: false, error: "reportUrl required" });
    const text = await getReportText(req.body.reportUrl);
    const embedding = (await embeddingModel.embedContent(text)).embedding
      .values;
    const reportPlagiarism = await checkPlagiarism(
      embedding,
      "report_embedding"
    );
    res.json({
      ok: true,
      plagiarism_score: reportPlagiarism.highestSimilarity,
      isPlagiarized: reportPlagiarism.plagiarized,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Plagiarism: Code
router.post("/plagiarism/code", async (req, res) => {
  try {
    if (!req.body.codeRepoUrl)
      return res.status(400).json({ ok: false, error: "codeRepoUrl required" });
    const text = await getCodeTextFromGithub(req.body.codeRepoUrl);
    const embedding = (await embeddingModel.embedContent(text)).embedding
      .values;
    const codePlagiarism = await checkPlagiarism(embedding, "code_embedding");
    res.json({
      ok: true,
      plagiarism_score: codePlagiarism.highestSimilarity,
      isPlagiarized: codePlagiarism.plagiarized,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Submission endpoint
router.post("/", async (req, res) => {
  try {
    const { studentId, problemId, codeRepoUrl, reportUrl, demoUrl } = req.body;
    if (!studentId || !problemId || !codeRepoUrl || !reportUrl || !demoUrl) {
      return res
        .status(400)
        .json({ ok: false, message: "Incomplete submission" });
    }

    const submissionId = uuidv4();
    const reportText = await getReportText(reportUrl);
    const codeText = await getCodeTextFromGithub(codeRepoUrl);

    const reportEmbedding = (await embeddingModel.embedContent(reportText))
      .embedding.values;
    const codeEmbedding = (await embeddingModel.embedContent(codeText))
      .embedding.values;

    const reportPlagiarism = await checkPlagiarism(
      reportEmbedding,
      "report_embedding"
    );
    const codePlagiarism = await checkPlagiarism(
      codeEmbedding,
      "code_embedding"
    );

    const plagiarismTypes = [];
    if (reportPlagiarism.plagiarized) plagiarismTypes.push("report");
    if (codePlagiarism.plagiarized) plagiarismTypes.push("code");

    let submissionStatus = plagiarismTypes.length > 0 ? "rejected" : "pending";

    // Insert submission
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

    // Insert plagiarism flags
    if (plagiarismTypes.length > 0) {
      const flagId = uuidv4();
      await execute(
        `INSERT INTO plagiarism_flags (flag_id, submission_id, similarity_score, matched_submission_id, type)
         SELECT ?, ?, ?, ?, TO_VARIANT(?)`,
        [
          flagId,
          submissionId,
          Math.max(
            reportPlagiarism.highestSimilarity,
            codePlagiarism.highestSimilarity
          ),
          reportPlagiarism.plagiarized
            ? reportPlagiarism.matchedSubmissionId
            : codePlagiarism.matchedSubmissionId,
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

    // Evaluate with LLM
    const evalJson = await evaluateWithLLM(reportUrl, codeRepoUrl, demoUrl);
    const totalScore = Object.values(evalJson.rubric).reduce(
      (a, b) => a + b,
      0
    );
    submissionStatus = totalScore < MIN_TOTAL_SCORE ? "rejected" : "evaluated";

    const scoreId = uuidv4();
    await execute(
      `INSERT INTO project_scores (score_id, submission_id, total_score, rubric_breakdown)
       SELECT ?, ?, ?, TO_VARIANT(?)`,
      [scoreId, submissionId, totalScore, JSON.stringify(evalJson.rubric)]
    );

    const feedbackId = uuidv4();
    await execute(
      `INSERT INTO project_feedback (feedback_id, submission_id, feedback_text)
       SELECT ?, ?, ?`,
      [feedbackId, submissionId, evalJson.feedback]
    );

    await execute(
      "UPDATE project_submissions SET submission_status=? WHERE submission_id=?",
      [submissionStatus, submissionId]
    );

    res.json({
      ok: true,
      evaluation_id: uuidv4(),
      total_score: totalScore,
      submission_status: submissionStatus,
      breakdown: evalJson,
    });
  } catch (err) {
    console.error("Evaluation error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Update submission with plagiarism check and LLM feedback
router.put("/update", async (req, res) => {
  try {
    const {
      submissionId,
      studentId,
      problemId,
      codeRepoUrl,
      reportUrl,
      demoUrl,
    } = req.body;

    if (
      !submissionId ||
      !studentId ||
      !problemId ||
      !codeRepoUrl ||
      !reportUrl ||
      !demoUrl
    ) {
      return res.status(400).json({
        ok: false,
        message:
          "Submission incomplete. Must include submissionId, report, code repository, and demo.",
      });
    }

    // 1️⃣ Fetch and embed report & code
    const reportText = await getReportText(reportUrl);
    const codeText = await getCodeTextFromGithub(codeRepoUrl);

    const reportEmbedding = (await embeddingModel.embedContent(reportText))
      .embedding.values;
    const codeEmbedding = (await embeddingModel.embedContent(codeText))
      .embedding.values;

    // 2️⃣ Check plagiarism
    const reportPlagiarism = await checkPlagiarism(
      reportEmbedding,
      "report_embedding",
      submissionId
    );
    const codePlagiarism = await checkPlagiarism(
      codeEmbedding,
      "code_embedding",
      submissionId
    );

    const plagiarismTypes = [];
    if (reportPlagiarism.plagiarized) plagiarismTypes.push("report");
    if (codePlagiarism.plagiarized) plagiarismTypes.push("code");

    let submissionStatus = plagiarismTypes.length > 0 ? "rejected" : "pending";

    // 3️⃣ Update submission record
    await execute(
      `UPDATE project_submissions SET 
        student_id=?,
        problem_id=?,
        code_repo_url=?,
        report_url=?,
        demo_url=?,
        submission_status=?,
        report_embedding=TO_VARIANT(?),
        code_embedding=TO_VARIANT(?)
       WHERE submission_id=?`,
      [
        studentId,
        problemId,
        codeRepoUrl,
        reportUrl,
        demoUrl,
        submissionStatus,
        JSON.stringify(reportEmbedding),
        JSON.stringify(codeEmbedding),
        submissionId,
      ]
    );

    // 4️⃣ Update or insert plagiarism flag
    if (plagiarismTypes.length > 0) {
      const existingFlag = await execute(
        `SELECT flag_id FROM plagiarism_flags WHERE submission_id=?`,
        [submissionId]
      );
      const similarityScore = Math.max(
        reportPlagiarism.highestSimilarity,
        codePlagiarism.highestSimilarity
      );
      const matchedId = reportPlagiarism.plagiarized
        ? reportPlagiarism.matchedSubmissionId
        : codePlagiarism.matchedSubmissionId;

      if (existingFlag.length > 0) {
        await execute(
          `UPDATE plagiarism_flags SET similarity_score=?, matched_submission_id=?, type=TO_VARIANT(?) WHERE submission_id=?`,
          [
            similarityScore,
            matchedId,
            JSON.stringify(plagiarismTypes),
            submissionId,
          ]
        );
      } else {
        const flagId = uuidv4();
        await execute(
          `INSERT INTO plagiarism_flags (flag_id, submission_id, similarity_score, matched_submission_id, type)
           SELECT ?, ?, ?, ?, TO_VARIANT(?)`,
          [
            flagId,
            submissionId,
            similarityScore,
            matchedId,
            JSON.stringify(plagiarismTypes),
          ]
        );
      }
    } else {
      // Remove flag if no plagiarism
      await execute(`DELETE FROM plagiarism_flags WHERE submission_id=?`, [
        submissionId,
      ]);
    }

    // 5️⃣ If no plagiarism, evaluate with LLM
    let totalScore = 0;
    let evalJson = null;
    if (plagiarismTypes.length === 0) {
      evalJson = await evaluateWithLLM(reportUrl, codeRepoUrl, demoUrl);
      totalScore = Object.values(evalJson.rubric).reduce((a, b) => a + b, 0);
      submissionStatus =
        totalScore < MIN_TOTAL_SCORE ? "rejected" : "evaluated";

      // Save scores
      const scoreId = uuidv4();
      await execute(
        `INSERT INTO project_scores (score_id, submission_id, total_score, rubric_breakdown)
         SELECT ?, ?, ?, TO_VARIANT(?)`,
        [scoreId, submissionId, totalScore, JSON.stringify(evalJson.rubric)]
      );

      // Save feedback
      const feedbackId = uuidv4();
      await execute(
        `INSERT INTO project_feedback (feedback_id, submission_id, feedback_text)
         SELECT ?, ?, ?`,
        [feedbackId, submissionId, evalJson.feedback]
      );

      // Update submission status
      await execute(
        "UPDATE project_submissions SET submission_status=? WHERE submission_id=?",
        [submissionStatus, submissionId]
      );
    }

    res.json({
      ok: true,
      submission_id: submissionId,
      submission_status: submissionStatus,
      plagiarism_detected: plagiarismTypes,
      total_score: totalScore,
      breakdown: evalJson,
    });
  } catch (err) {
    console.error("Update submission error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
