/**
 * 迁移痕迹（pi-onedev#196 / #189 §6）：marker 与 provenance 块是纯函数；
 * 幂等预检只做判定，不建单。
 */
import { describe, expect, it } from "vitest";

import {
	evaluateIdempotency,
	findMigrationMarkers,
	migrationMarker,
	parseMigrationMarker,
	provenanceBlock,
	sourceSnapshotDigest,
} from "../src/migrate/provenance.js";

const markerInput = { project: "src/proj", number: 196, sha8: "deadbeef" };

describe("migrate provenance: 幂等 marker（#189 §6）", () => {
	it("marker 形状逐字节固定：<!-- pi-onedev:migrated-from:{project}#{number}:{sha8} -->", () => {
		expect(migrationMarker(markerInput)).toBe(
			"<!-- pi-onedev:migrated-from:src/proj#196:deadbeef -->"
		);
	});

	it("parse round-trip；find 取全部；畸形 marker 返回 null", () => {
		const text = `a\n${migrationMarker(markerInput)}\nb ${migrationMarker({ project: "x", number: 1, sha8: "00000000" })}`;
		expect(parseMigrationMarker(text)).toEqual({
			project: "src/proj",
			number: 196,
			sha8: "deadbeef",
			raw: "<!-- pi-onedev:migrated-from:src/proj#196:deadbeef -->",
		});
		expect(findMigrationMarkers(text).map((m) => m.number)).toEqual([196, 1]);
		expect(parseMigrationMarker("no marker here")).toBeNull();
		expect(parseMigrationMarker("<!-- pi-onedev:migrated-from:src/proj#196:XYZ -->")).toBeNull();
	});

	it("snapshot 摘要：键序无关、值变则变；恒为 8 位 hex", () => {
		const a = sourceSnapshotDigest({ b: 1, a: [1, 2, { z: true, y: null }] });
		const b = sourceSnapshotDigest({ a: [1, 2, { y: null, z: true }], b: 1 });
		expect(a).toBe(b);
		expect(a).toMatch(/^[0-9a-f]{8}$/);
		expect(sourceSnapshotDigest({ a: 1 })).not.toBe(sourceSnapshotDigest({ a: 2 }));
	});

	it("provenance 块含 marker / 源 ref / 提交时间 / 提交人 / 不可保留项", () => {
		const block = provenanceBlock({
			marker: migrationMarker(markerInput),
			sourceRef: "src/proj#196",
			submittedAt: "2026-11-26T06:33:12.079+00:00",
			submitter: "alice",
			nonPreservable: ["编号", "提交时间", "评论时间"],
		});
		expect(block).toContain("<!-- pi-onedev:migrated-from:src/proj#196:deadbeef -->");
		expect(block).toContain("src/proj#196");
		expect(block).toContain("2026-11-26T06:33:12.079+00:00");
		expect(block).toContain("alice");
		for (const item of ["编号", "提交时间", "评论时间"]) expect(block).toContain(item);
		expect(parseMigrationMarker(block)?.sha8).toBe("deadbeef");
	});

	it("幂等判定：同源 sha ⇒ reuse；不同 sha ⇒ conflict；无命中 ⇒ create", () => {
		const marker = parseMigrationMarker(migrationMarker(markerInput)) as ReturnType<
			typeof parseMigrationMarker
		>;
		if (marker === null) throw new Error("marker fixture invalid");
		expect(
			evaluateIdempotency([null, `body ${migrationMarker(markerInput)}`], marker)
		).toMatchObject({ hit: true, conflict: false });
		expect(
			evaluateIdempotency([`body ${migrationMarker({ ...markerInput, sha8: "cafebabe" })}`], marker)
		).toMatchObject({ hit: true, conflict: true });
		expect(evaluateIdempotency([undefined, "no marker"], marker)).toMatchObject({
			hit: false,
			conflict: false,
		});
	});
});
