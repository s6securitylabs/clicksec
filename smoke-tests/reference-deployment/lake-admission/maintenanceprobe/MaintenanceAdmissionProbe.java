// SPDX-License-Identifier: Apache-2.0
package io.clicksec.lake.admission;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.apache.iceberg.ExpireSnapshots;
import org.apache.iceberg.RewriteFiles;
import org.apache.iceberg.Table;

public final class MaintenanceAdmissionProbe {
  private static final long ACTIVE_FENCE = 7;
  private static long currentSnapshot = 41;
  private static final Map<String, Receipt> receipts = new ConcurrentHashMap<>();

  private record Command(
      String commandId,
      String teamId,
      String tableId,
      long fence,
      long baseSnapshot,
      String action,
      String parameterDigest) {}

  private record Receipt(String commandId, String digest, long baseSnapshot, long committedSnapshot) {}

  private static Receipt execute(Command command) throws Exception {
    requireBounded(command);
    String digest = digest(command);
    Receipt prior = receipts.get(command.commandId());
    if (prior != null) {
      if (!prior.digest().equals(digest)) {
        throw new IllegalStateException("command collision STOP");
      }
      return prior;
    }
    if (command.fence() != ACTIVE_FENCE) {
      throw new IllegalStateException("stale tenant/table fence");
    }
    if (command.baseSnapshot() != currentSnapshot) {
      throw new IllegalStateException("catalog CAS base snapshot mismatch");
    }
    Receipt receipt = new Receipt(command.commandId(), digest, currentSnapshot, currentSnapshot + 1);
    currentSnapshot++;
    receipts.put(command.commandId(), receipt);
    return receipt;
  }

  private static void requireBounded(Command command) {
    if (command.commandId().isBlank()
        || command.teamId().isBlank()
        || command.tableId().isBlank()
        || command.parameterDigest().isBlank()) {
      throw new IllegalArgumentException("missing caller-persisted command identity");
    }
    if (!command.action().equals("rewrite") && !command.action().equals("expire")) {
      throw new IllegalArgumentException("continuous ingest authority is prohibited");
    }
  }

  private static String digest(Command command) throws Exception {
    String canonical =
        String.join(
            "\u001f",
            command.teamId(),
            command.tableId(),
            Long.toString(command.fence()),
            Long.toString(command.baseSnapshot()),
            command.action(),
            command.parameterDigest());
    return HexFormat.of().formatHex(
        MessageDigest.getInstance("SHA-256")
            .digest(canonical.getBytes(StandardCharsets.UTF_8)));
  }

  public static void main(String[] args) throws Exception {
    Table.class.getMethod("newRewrite");
    Table.class.getMethod("expireSnapshots");
    RewriteFiles.class.getMethod("validateFromSnapshot", long.class);
    ExpireSnapshots.class.getMethod("expireOlderThan", long.class);

    if (args.length > 0) {
      MaintenanceCommand.run(args);
      return;
    }

    Command first =
        new Command(
            "maintenance-0001",
            "team-a",
            "logs-a",
            7,
            41,
            "rewrite",
            "sha256:params-a");
    execute(first);
    Receipt reconciled = receipts.get("maintenance-0001");
    if (reconciled == null
        || reconciled.baseSnapshot() != 41
        || reconciled.committedSnapshot() != 42) {
      throw new AssertionError("lost response was not recoverable by stable command identity");
    }
    if (!execute(first).equals(reconciled)) {
      throw new AssertionError("same command did not reconcile idempotently");
    }
    expectFailure(
        () ->
            execute(
                new Command(
                    "maintenance-0001",
                    "team-a",
                    "logs-a",
                    7,
                    42,
                    "expire",
                    "sha256:different")),
        "command collision STOP");
    expectFailure(
        () ->
            execute(
                new Command(
                    "maintenance-0002",
                    "team-a",
                    "logs-a",
                    7,
                    41,
                    "expire",
                    "sha256:params-b")),
        "catalog CAS base snapshot mismatch");
    expectFailure(
        () ->
            execute(
                new Command(
                    "maintenance-0003",
                    "team-b",
                    "logs-a",
                    6,
                    42,
                    "rewrite",
                    "sha256:params-c")),
        "stale tenant/table fence");
    expectFailure(
        () ->
            execute(
                new Command(
                    "maintenance-0004",
                    "team-a",
                    "logs-a",
                    7,
                    42,
                    "consume",
                    "sha256:params-d")),
        "continuous ingest authority is prohibited");
    System.out.println(
        "PASS bounded rewrite/expiry command identity, fence, CAS, base snapshot and lost-response lookup");
  }

  private static void expectFailure(ThrowingRunnable runnable, String message) throws Exception {
    try {
      runnable.run();
      throw new AssertionError("expected: " + message);
    } catch (IllegalArgumentException | IllegalStateException expected) {
      if (!expected.getMessage().equals(message)) {
        throw expected;
      }
    }
  }

  @FunctionalInterface
  private interface ThrowingRunnable {
    void run() throws Exception;
  }
}
