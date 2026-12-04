import { describe, expect, it, vi } from "vitest";

import { syncPolarCustomer } from "./customer-sync.js";
import type { PolarCustomerClient, PolarCustomerRecord } from "./customer-sync.js";

const mockClient = (items: PolarCustomerRecord[] = []) => {
  const list = vi.fn(async () => ({ result: { items } }));
  const create = vi.fn(async () => ({ id: "cust_new" }));
  const update = vi.fn(async () => ({ id: items[0]?.id ?? "cust_existing" }));
  const client: PolarCustomerClient = {
    customers: { create, list, update },
  };
  return { client, create, list, update };
};

describe("shared-org safe Polar customer sync", () => {
  it("skips when disabled or client is missing", async () => {
    const { client, list } = mockClient();
    expect(
      await syncPolarCustomer(
        { email: "a@b.com", id: "user-1" },
        { client, enabled: false }
      )
    ).toEqual({ reason: "disabled", status: "skipped" });
    expect(
      await syncPolarCustomer(
        { email: "a@b.com", id: "user-1" },
        { client: null }
      )
    ).toEqual({ reason: "no_client", status: "skipped" });
    expect(list).not.toHaveBeenCalled();
  });

  it("creates a customer when email does not exist in Polar", async () => {
    const { client, create, update } = mockClient([]);
    const result = await syncPolarCustomer(
      { email: "kitze@example.com", id: "u_1", name: "Kitze" },
      { client, namespace: "flavors" }
    );

    expect(result).toEqual({ externalId: "flavors:u_1", status: "created" });
    expect(create).toHaveBeenCalledWith({
      email: "kitze@example.com",
      externalId: "flavors:u_1",
      name: "Kitze",
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("does NOT overwrite externalId belonging to another app in the shared Polar org", async () => {
    const warn = vi.fn();
    const { client, create, update } = mockClient([
      {
        email: "kitze@example.com",
        externalId: "gifs:other_user_id",
        id: "cust_shared",
      },
    ]);

    const result = await syncPolarCustomer(
      { email: "kitze@example.com", id: "u_flavors" },
      { client, logger: { warn }, namespace: "flavors" }
    );

    expect(result).toEqual({
      customerId: "cust_shared",
      existingExternalId: "gifs:other_user_id",
      requestedExternalId: "flavors:u_flavors",
      status: "conflict",
    });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("links an existing customer whose externalId is empty", async () => {
    const { client, update } = mockClient([
      { email: "kitze@example.com", externalId: null, id: "cust_unlinked" },
    ]);

    const result = await syncPolarCustomer(
      { email: "kitze@example.com", id: "u_1" },
      { client }
    );

    expect(result).toEqual({
      customerId: "cust_unlinked",
      externalId: "u_1",
      status: "linked_existing",
    });
    expect(update).toHaveBeenCalledWith({
      customerUpdate: { externalId: "u_1" },
      id: "cust_unlinked",
    });
  });

  it("returns already_linked without calling update when externalId matches", async () => {
    const { client, update } = mockClient([
      { email: "kitze@example.com", externalId: "u_1", id: "cust_same" },
    ]);

    const result = await syncPolarCustomer(
      { email: "kitze@example.com", id: "u_1" },
      { client }
    );

    expect(result).toEqual({
      customerId: "cust_same",
      externalId: "u_1",
      status: "already_linked",
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("never blocks sign-up when Polar errors by default, and supports throwOnError", async () => {
    const boom = new Error("Polar 503");
    const error = vi.fn();
    const client: PolarCustomerClient = {
      customers: {
        create: vi.fn(),
        list: vi.fn(async () => {
          throw boom;
        }),
        update: vi.fn(),
      },
    };

    const result = await syncPolarCustomer(
      { email: "kitze@example.com", id: "u_1" },
      { client, logger: { error } }
    );
    expect(result).toEqual({ error: boom, status: "error" });
    expect(error).toHaveBeenCalledOnce();

    await expect(
      syncPolarCustomer(
        { email: "kitze@example.com", id: "u_1" },
        { client, logger: { error }, throwOnError: true }
      )
    ).rejects.toThrow("Polar 503");
  });
});
