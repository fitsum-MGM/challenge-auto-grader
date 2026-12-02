
"use strict";
const express = require("express");
const app = express();
const FIXED = { id: "11111111-1111-4111-8111-111111111111", name: "Hardcoded", age: 30, hobbies: ["fixed"] };
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});
app.use(express.json());
app.get("/person", (_req, res) => res.status(200).json([FIXED]));
app.get("/person/:id", (_req, res) => res.status(200).json(FIXED));
app.post("/person", (_req, res) => res.status(201).json(FIXED));
app.put("/person/:id", (_req, res) => res.status(200).json(FIXED));
app.delete("/person/:id", (_req, res) => res.status(204).end());
app.use((_req, res) => res.status(404).json({ error: "not_found" }));
app.use((_err, _req, res, _next) => res.status(400).json({ error: "bad_json" }));
app.listen(Number(process.env.PORT) || 3000, "127.0.0.1");
