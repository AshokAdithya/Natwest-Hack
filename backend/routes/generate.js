// src/routes/generateProblem.js

import express from "express";
import { v4 as uuidv4 } from "uuid";
import { execute } from "../config/snowflake.js";
import { GoogleGenerativeAI } from "@google/generative-ai";

const router = express.Router();
const GEMINI_API_KEY = process.env.LLM_KEY || "";
const geminiClient = new GoogleGenerativeAI(GEMINI_API_KEY);

function getFallbackProblem() {
  return {
    title: "Smart Attendance System",
    description:
      "Develop an AI-powered attendance system for classrooms using facial recognition.",
    functional_requirements:
      "Track attendance, generate reports, alert anomalies.",
  };
}

async function callLLM(prompt) {
  if (!GEMINI_API_KEY) {
    return [getFallbackProblem()];
  }

  try {
    const model = geminiClient.getGenerativeModel({
      model: "gemini-2.5-flash",
      generationConfig: { responseMimeType: "application/json" },
    });
    const result = await model.generateContent(prompt);
    return JSON.parse(result.response.text());
  } catch (err) {
    console.error("LLM error:", err.message);
    return [getFallbackProblem()];
  }
}

// 1. Generate problems (not stored in DB)
router.post("/", async (req, res) => {
  try {
    const { learningObjective, difficulty, timeBudget, count = 1 } = req.body;

    if (!learningObjective || !difficulty || !timeBudget) {
      return res
        .status(400)
        .json({ ok: false, error: "Missing required fields" });
    }

    const prompt = `
Generate {count} **unique, non-cliché real-world semester project problems** tailored for the learning objective "{learningObjective}". 
Each project must:
- Be practical, relevant, and realistic in scope (not toy or overused ideas like "to-do apps" or "library management systems").  
- Clearly define its purpose, real-world context, and expected outcomes.  
- Match the given difficulty level: "{difficulty}".  
- Fit within the available time budget in months: "{timeBudget}". 

Return ONLY valid JSON (array if multiple) with the following fields for each project:
{
  "title": "string",
  "description": "string",
  "project_domain": "string",
  "time_budget" : "string",
  "difficulty" : "string",
  "functional_requirements": "string"
}

Rules:
- Ensure the problems are diverse, technically deep, and encourage creativity, while being feasible for a semester project.
- Ensure each project is **different from others** in idea, domain, or approach, and do not repeat any project.
`;

    let problems = await callLLM(prompt);

    if (!Array.isArray(problems)) problems = [problems];

    res.json({ ok: true, problems });
  } catch (e) {
    console.error("Route error:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 2. Store chosen project from generated list
router.post("/choose", async (req, res) => {
  try {
    const { studentId, project } = req.body;

    if (!studentId || !project) {
      return res
        .status(400)
        .json({ ok: false, error: "studentId and project are required" });
    }

    const problemId = uuidv4();

    console.log(project);

    await execute(
      `
  INSERT INTO project_problems
    (problem_id, title, description, functional_requirements, project_domain, difficulty, time_budget, created_by)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,
      [
        problemId,
        project.title,
        project.description,
        project.functional_requirements,
        project.project_domain,
        project.difficulty,
        project.time_budget,
        studentId,
      ]
    );

    res.json({ ok: true, problem_id: problemId, project });
  } catch (err) {
    console.error("DB Insert error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 3. Store custom project inputted by student
router.post("/custom", async (req, res) => {
  try {
    const { studentId, project } = req.body;

    if (!studentId || !project) {
      return res.status(400).json({
        ok: false,
        error: "Missing required fields for custom project",
      });
    }

    const problemId = uuidv4();

    await execute(
      `
  INSERT INTO project_problems
    (problem_id, title, description, functional_requirements, project_domain, difficulty, time_budget, created_by)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,
      [
        problemId,
        project.title,
        project.description,
        project.functional_requirements,
        project.project_domain,
        project.difficulty,
        project.time_budget,
        studentId,
      ]
    );

    res.json({
      ok: true,
      problem_id: problemId,
      project: project,
    });
  } catch (err) {
    console.error("DB Insert error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
