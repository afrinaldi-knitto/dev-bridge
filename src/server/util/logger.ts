import pino from "pino";

export const logger = pino({
  level: process.env.DEVBRIDGE_LOG ?? "info",
  transport: process.env.NODE_ENV === "production" ? undefined : undefined,
});
