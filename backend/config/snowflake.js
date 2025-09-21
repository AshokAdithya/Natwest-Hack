// src/config/snowflake.js
import dotenv from "dotenv";
import snowflake from "snowflake-sdk";

dotenv.config();

const connOptions = {
  account: process.env.SNOWFLAKE_ACCOUNT,
  username: process.env.SNOWFLAKE_USER,
  password: process.env.SNOWFLAKE_PASSWORD,
  warehouse: process.env.SNOWFLAKE_WAREHOUSE,
  database: process.env.SNOWFLAKE_DATABASE || "LEARNAIX",
  schema: process.env.SNOWFLAKE_SCHEMA || "PROJECT_EVAL",
  // Enable connection pooling
  connectionPool: {
    max: 10, // Max connections in pool
    min: 0,
    acquireTimeoutMillis: 30000,
  },
};

let connection = null;

const getConnection = () => {
  if (connection && connection.isUp()) return connection;

  connection = snowflake.createConnection(connOptions);

  connection.on("error", (err) => {
    console.error("Snowflake connection error:", err);
    connection = null; // Reset connection on error
  });

  connection.connect((err, conn) => {
    if (err) {
      console.error("Unable to connect to Snowflake:", err.message);
      throw err;
    }
    console.log("Connected to Snowflake as", conn.getId());
  });

  return connection;
};

const execute = (sql, binds = []) => {
  const conn = getConnection();
  return new Promise((resolve, reject) => {
    const stmt = conn.execute({
      sqlText: sql,
      binds,
      complete: (err, stmt, rows) => {
        if (err) {
          console.error("Snowflake query error:", { sql, error: err.message });
          reject(err);
        } else {
          resolve(rows); // Explicitly clean up statement
        }
      },
    });
  });
};

// Optional: Cleanup on process exit
process.on("SIGINT", () => {
  if (connection) {
    connection.destroy((err) => {
      if (err) console.error("Error closing Snowflake connection:", err);
      process.exit();
    });
  }
});

export { getConnection, execute };
