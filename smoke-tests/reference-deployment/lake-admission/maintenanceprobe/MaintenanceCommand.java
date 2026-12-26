// SPDX-License-Identifier: Apache-2.0
package io.clicksec.lake.admission;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.Map;
import java.util.Set;
import org.apache.iceberg.CatalogProperties;
import org.apache.iceberg.DataFile;
import org.apache.iceberg.FileFormat;
import org.apache.iceberg.FileScanTask;
import org.apache.iceberg.PartitionSpec;
import org.apache.iceberg.Snapshot;
import org.apache.iceberg.StructLike;
import org.apache.iceberg.Table;
import org.apache.iceberg.catalog.Namespace;
import org.apache.iceberg.catalog.TableIdentifier;
import org.apache.iceberg.data.GenericAppenderFactory;
import org.apache.iceberg.data.IcebergGenerics;
import org.apache.iceberg.data.Record;
import org.apache.iceberg.io.CloseableIterable;
import org.apache.iceberg.io.DataWriter;
import org.apache.iceberg.io.OutputFileFactory;
import org.apache.iceberg.rest.RESTCatalog;

final class MaintenanceCommand {
  private record Command(
      String commandId,
      String teamId,
      String tableId,
      long fence,
      long baseSnapshot,
      String action,
      String parameterDigest) {}

  static void run(String[] args) throws Exception {
    try {
      if (args[0].equals("rewrite")) {
        rewrite(args);
        return;
      }
      if (args[0].equals("expire")) {
        expire(args);
        return;
      }
      throw new IllegalArgumentException("continuous ingest authority is prohibited");
    } catch (LostResponseException expected) {
      System.exit(75);
    }
  }

  private static Command command(String[] args, String action) {
    if (args.length != 11) {
      throw new IllegalArgumentException(action + " requires ten bounded arguments");
    }
    Command command =
        new Command(
            args[1],
            args[2],
            args[3] + "." + args[4],
            Long.parseLong(args[5]),
            Long.parseLong(args[6]),
            action,
            args[7]);
    if (command.commandId().isBlank()
        || command.teamId().isBlank()
        || command.fence() != 7
        || command.baseSnapshot() < 1
        || command.parameterDigest().isBlank()) {
      throw new IllegalArgumentException("maintenance command is not bounded");
    }
    return command;
  }

  private static RESTCatalog catalog() {
    RESTCatalog catalog = new RESTCatalog();
    catalog.initialize(
        "clicksec-maintenance",
        Map.of(
            CatalogProperties.URI,
            environment("CLICKSEC_CATALOG_URI"),
            CatalogProperties.WAREHOUSE_LOCATION,
            environment("CLICKSEC_WAREHOUSE"),
            "header.X-Iceberg-Access-Delegation",
            "remote-signing"));
    return catalog;
  }

  private static String environment(String name) {
    String value = System.getenv(name);
    if (value == null || value.isBlank()) {
      throw new IllegalArgumentException("missing " + name);
    }
    return value;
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
    return sha256(canonical);
  }

  private static String sha256(String value) throws Exception {
    return HexFormat.of().formatHex(
        MessageDigest.getInstance("SHA-256")
            .digest(value.getBytes(StandardCharsets.UTF_8)));
  }

  private static void requireIntent(Path intent, Command command) throws Exception {
    if (!Files.isRegularFile(intent)
        || Files.readString(intent, StandardCharsets.UTF_8)
            .lines()
            .noneMatch(("commandDigest=" + digest(command))::equals)) {
      throw new IllegalStateException("durable command intent missing or collided");
    }
  }

  private static boolean reconcile(Path receipt, Command command) throws Exception {
    if (!Files.exists(receipt)) return false;
    if (!Files.readString(receipt, StandardCharsets.UTF_8)
        .contains("commandDigest=" + digest(command))) {
      throw new IllegalStateException("ambiguous maintenance receipt");
    }
    System.out.println("PASS looked-up command=" + command.commandId());
    return true;
  }

  private static void requireCurrent(Table table, Command command) {
    table.refresh();
    if (table.currentSnapshot() == null
        || table.currentSnapshot().snapshotId() != command.baseSnapshot()) {
      throw new IllegalStateException("catalog CAS base snapshot mismatch");
    }
  }

  private static void writeReceipt(
      Path receipt, Command command, long committed, int inputFileCount, Set<DataFile> files)
      throws Exception {
    StringBuilder content =
        new StringBuilder()
            .append("commandId=").append(command.commandId()).append('\n')
            .append("commandDigest=").append(digest(command)).append('\n')
            .append("baseSnapshot=").append(command.baseSnapshot()).append('\n')
            .append("committedSnapshot=").append(committed).append('\n')
            .append("inputFileCount=").append(inputFileCount).append('\n');
    for (DataFile file : files) {
      content.append("outputPathHash=").append(sha256(file.location().toString())).append('\n');
    }
    Files.writeString(
        receipt,
        content.toString(),
        StandardCharsets.UTF_8,
        StandardOpenOption.CREATE_NEW,
        StandardOpenOption.WRITE);
  }

  private static void rewrite(String[] args) throws Exception {
    Command command = command(args, "rewrite");
    Path intent = Path.of(args[9]);
    Path receipt = Path.of(args[10]);
    requireIntent(intent, command);
    if (reconcile(receipt, command)) return;
    long targetBytes = Long.parseLong(args[8]);
    if (targetBytes < 67_108_864L || targetBytes > 536_870_912L) {
      throw new IllegalArgumentException("rewrite target is outside the admitted bound");
    }

    try (RESTCatalog catalog = catalog()) {
      Table table = catalog.loadTable(TableIdentifier.of(Namespace.of(args[3]), args[4]));
      requireCurrent(table, command);
      Set<DataFile> inputs = new HashSet<>();
      StructLike partition = null;
      PartitionSpec spec = null;
      try (CloseableIterable<FileScanTask> tasks =
          table.newScan().useSnapshot(command.baseSnapshot()).planFiles()) {
        for (FileScanTask task : tasks) {
          if (!task.deletes().isEmpty()) {
            throw new IllegalStateException("delete-file rewrite is outside the admitted command");
          }
          if (partition != null
              && !partition.toString().equals(task.file().partition().toString())) {
            throw new IllegalStateException("rewrite crosses an exact partition");
          }
          inputs.add(task.file());
          partition = task.file().partition();
          spec = table.specs().get(task.file().specId());
        }
      }
      if (inputs.size() < 2 || partition == null || spec == null) {
        throw new IllegalStateException("rewrite requires at least two exact input files");
      }

      GenericAppenderFactory appender =
          new GenericAppenderFactory(table, table.schema(), spec, Map.of(), null, null);
      OutputFileFactory outputs =
          OutputFileFactory.builderFor(table, 0, 0)
              .defaultSpec(spec)
              .format(FileFormat.PARQUET)
              .operationId(command.commandId())
              .build();
      DataWriter<Record> writer =
          appender.newDataWriter(outputs.newOutputFile(partition), FileFormat.PARQUET, partition);
      try (CloseableIterable<Record> rows =
          IcebergGenerics.read(table).useSnapshot(command.baseSnapshot()).build()) {
        for (Record row : rows) writer.write(row);
      }
      writer.close();
      Set<DataFile> outputFiles = Set.of(writer.toDataFile());
      try {
        table.newRewrite()
            .validateFromSnapshot(command.baseSnapshot())
            .rewriteFiles(inputs, outputFiles)
            .commit();
      } catch (RuntimeException failure) {
        outputFiles.forEach(file -> table.io().deleteFile(file.location().toString()));
        throw failure;
      }
      table.refresh();
      writeReceipt(
          receipt, command, table.currentSnapshot().snapshotId(), inputs.size(), outputFiles);
      if ("1".equals(System.getenv("CLICKSEC_LOSE_RESPONSE"))) {
        throw new LostResponseException();
      }
    }
  }

  private static void expire(String[] args) throws Exception {
    Command command = command(args, "expire");
    Path intent = Path.of(args[9]);
    Path receipt = Path.of(args[10]);
    requireIntent(intent, command);
    if (reconcile(receipt, command)) return;
    try (RESTCatalog catalog = catalog()) {
      Table table = catalog.loadTable(TableIdentifier.of(Namespace.of(args[3]), args[4]));
      requireCurrent(table, command);
      table.expireSnapshots()
          .expireOlderThan(Long.parseLong(args[8]))
          .retainLast(2)
          .cleanExpiredFiles(true)
          .commit();
      table.refresh();
      deleteExactOldOrphan(table);
      writeReceipt(receipt, command, table.currentSnapshot().snapshotId(), 0, Set.of());
    }
  }

  private static void deleteExactOldOrphan(Table table) throws Exception {
    String orphan = System.getenv("CLICKSEC_EXACT_ORPHAN");
    if (orphan == null || orphan.isBlank()) return;
    if (!orphan.startsWith(table.location() + "/")) {
      throw new IllegalStateException("orphan is outside the exact table location");
    }
    Instant createdAt = Instant.parse(environment("CLICKSEC_ORPHAN_CREATED_AT"));
    Instant policyNow = Instant.parse(environment("CLICKSEC_POLICY_NOW"));
    if (createdAt.plusSeconds(86_400).isAfter(policyNow)) {
      throw new IllegalStateException("orphan is younger than the admitted minimum age");
    }
    for (Snapshot snapshot : table.snapshots()) {
      try (CloseableIterable<FileScanTask> tasks =
          table.newScan().useSnapshot(snapshot.snapshotId()).planFiles()) {
        for (FileScanTask task : tasks) {
          if (task.file().location().toString().equals(orphan)) {
            throw new IllegalStateException("referenced object cannot be deleted");
          }
        }
      }
    }
    table.io().deleteFile(orphan);
  }

  private static final class LostResponseException extends RuntimeException {}

  private MaintenanceCommand() {}
}
