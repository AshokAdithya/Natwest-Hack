import dotenv from "dotenv";

dotenv.config();

import express from "express";
import bodyParser from "body-parser";
import generateRouter from "./routes/generate.js";
import submitRouter from "./routes/submit.js";
import { getConnection } from "./config/snowflake.js";

const app = express();
app.use(bodyParser.json({ limit: "5mb" }));
app.use("/api/generate", generateRouter);
app.use("/api/submit", submitRouter);

const PORT = process.env.PORT || 4000;

const startServer = async () => {
  try {
    // Try connecting to Snowflake
    getConnection();
    console.log("Snowflake connection established.");
  } catch (e) {
    console.warn(
      "Snowflake connection problem (will attempt later):",
      e.message
    );
  }

  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
};

startServer();
