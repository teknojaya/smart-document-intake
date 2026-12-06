import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { getConfig } from "../config/env";

let client: PrismaClient | undefined;

export function getPrisma(): PrismaClient {
  client ??= new PrismaClient({
    adapter: new PrismaPg({ connectionString: getConfig().databaseUrl }),
  });
  return client;
}

export async function disconnectPrisma(): Promise<void> {
  if (client) await client.$disconnect();
  client = undefined;
}
