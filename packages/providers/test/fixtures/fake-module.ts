import { PassThrough } from "node:stream";
import { defineProvider, type Channel, type ProviderV1 } from "../../src/index.ts";

let setups = 0;
let channelsClosed = 0;

export function setupCount(): number {
  return setups;
}

export function closedChannelCount(): number {
  return channelsClosed;
}

export default defineProvider(({ name, config }) => {
  setups += 1;
  if (config.broken) {
    return { info: "not a function" } as unknown as ProviderV1;
  }

  const protocol = typeof config.protocol === "string" ? config.protocol : "1.0";
  const channel = config.channel === "stdio" ? "stdio" : "dial-home";
  let statusCalls = 0;

  const provider: ProviderV1 = {
    info: async () => {
      return {
        protocol,
        name: "fake-module",
        version: "0.0.0",
        capabilities: {
          images: ["oci"],
          arch: ["amd64", "arm64"],
          channel,
          sizes: [{ cpu: 1, memoryMb: 512, diskGb: 5 }],
        },
        configSchema: {},
      };
    },
    create: async (req) => {
      return { handle: { leafId: req.leafId }, size: req.size };
    },
    start: async () => {},
    stop: async () => {},
    destroy: async () => {},
    status: async () => {
      statusCalls += 1;
      if (config.hang) {
        return new Promise(() => {});
      }
      return { status: "running", message: `${name} status call ${statusCalls}` };
    },
  };

  if (channel === "stdio" && !config.noChannel) {
    provider.channel = async () => {
      const delayMs = typeof config.channelDelayMs === "number" ? config.channelDelayMs : 0;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      const pipe = new PassThrough();
      const opened: Channel = {
        readable: pipe,
        writable: pipe,
        close: () => {
          channelsClosed += 1;
          pipe.end();
        },
      };
      return opened;
    };
  }
  return provider;
});
