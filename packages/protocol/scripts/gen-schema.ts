import { writeFileSync } from "node:fs";
import { agentJsonSchemaText } from "../src/agent-schema.ts";

const out = new URL("../schema/agent.json", import.meta.url);
writeFileSync(out, agentJsonSchemaText());
console.log(`wrote ${out.pathname}`);
