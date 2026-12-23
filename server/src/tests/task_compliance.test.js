import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import app from "../app.js";
import { query } from "../config/db.js";
import { generateToken } from "../middlewares/auth.js";
import { checkComplianceNow } from "../services/complianceSupervisor.js";

const PORT = 5098;
let server;
let baseUrl;

const testCompany = "comp_sla_test_corp";
const testAdmin = {
  id: "usr_admin_sla_test",
  name: "SLA Admin",
  email: "sla_admin@test.local",
  role: "admin",
  companyId: testCompany
};
const testEmp = {
  id: "usr_emp_sla_test",
  name: "SLA Employee",
  email: "sla_emp@test.local",
  role: "employee",
  companyId: testCompany
};

let adminToken;
let empToken;

describe("Task SLA & Hourly Report Compliance Engine Test Suite", () => {
  before(async () => {
    server = http.createServer(app);
    await new Promise(resolve => server.listen(PORT, resolve));
    baseUrl = `http://localhost:${PORT}/api`;

    // Seed test company and users
    await query(`INSERT INTO companies (id, name, slug) VALUES ($1, 'SLA Corp', 'sla-corp') ON CONFLICT (id) DO NOTHING`, [testCompany]);
    await query(`INSERT INTO users (id, name, email, password_hash, role, company_id) VALUES ($1, $2, $3, 'hashed', 'admin', $4) ON CONFLICT (id) DO NOTHING`, [testAdmin.id, testAdmin.name, testAdmin.email, testCompany]);
    await query(`INSERT INTO users (id, name, email, password_hash, role, company_id) VALUES ($1, $2, $3, 'hashed', 'employee', $4) ON CONFLICT (id) DO NOTHING`, [testEmp.id, testEmp.name, testEmp.email, testCompany]);

    // Clean any residual test tasks and attendance
    await query(`DELETE FROM tasks WHERE company_id = $1`, [testCompany]);
    await query(`DELETE FROM hourly_reports WHERE company_id = $1`, [testCompany]);
    await query(`DELETE FROM attendance WHERE company_id = $1`, [testCompany]);

    adminToken = generateToken({ id: testAdmin.id, email: testAdmin.email, role: testAdmin.role, companyId: testCompany });
    empToken = generateToken({ id: testEmp.id, email: testEmp.email, role: testEmp.role, companyId: testCompany });
  });

  after(async () => {
    // Cleanup
    await query(`DELETE FROM tasks WHERE company_id = $1`, [testCompany]);
    await query(`DELETE FROM hourly_reports WHERE company_id = $1`, [testCompany]);
    await query(`DELETE FROM attendance WHERE company_id = $1`, [testCompany]);
    await query(`DELETE FROM notifications WHERE user_id IN ($1, $2)`, [testAdmin.id, testEmp.id]);
    await query(`DELETE FROM users WHERE id IN ($1, $2)`, [testAdmin.id, testEmp.id]);
    await query(`DELETE FROM companies WHERE id = $1`, [testCompany]);

    await new Promise(resolve => server.close(resolve));
  });

  it("1. Employee finishes task within deadline -> marked completed_on_time", async () => {
    const futureDue = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(); // 2 hours in future

    // Admin creates task
    const createRes = await fetch(`${baseUrl}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: "Build Homepage Banner",
        deadline: futureDue,
        dueDate: futureDue,
        assignedTo: testEmp.id,
        companyId: testCompany
      })
    });
    assert.strictEqual(createRes.status, 201);
    const task = await createRes.json();

    // Employee views task
    const viewRes = await fetch(`${baseUrl}/tasks/${task.id}/view`, {
      method: "POST",
      headers: { Authorization: `Bearer ${empToken}` }
    });
    assert.strictEqual(viewRes.status, 200);
    const viewedTask = await viewRes.json();
    assert.ok(viewedTask.viewed_at, "Task must have viewed_at timestamp");
    assert.strictEqual(viewedTask.status, "accepted");

    // Employee completes task before deadline
    const compRes = await fetch(`${baseUrl}/tasks/${task.id}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${empToken}` },
      body: JSON.stringify({ completionNotes: "Finished design files on time" })
    });
    assert.strictEqual(compRes.status, 200);
    const completed = await compRes.json();
    assert.strictEqual(completed.status, "completed");
    assert.strictEqual(completed.completion_status, "completed_on_time");
  });

  it("2. Employee finishes task after deadline -> marked completed_overdue", async () => {
    const pastDue = new Date(Date.now() - 30 * 60 * 1000).toISOString(); // 30 minutes in past

    const createRes = await fetch(`${baseUrl}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: "Fix Navigation Bar",
        deadline: pastDue,
        dueDate: pastDue,
        assignedTo: testEmp.id,
        companyId: testCompany
      })
    });
    const task = await createRes.json();

    const compRes = await fetch(`${baseUrl}/tasks/${task.id}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${empToken}` },
      body: JSON.stringify({ completionNotes: "Delivered late" })
    });
    assert.strictEqual(compRes.status, 200);
    const completed = await compRes.json();
    assert.strictEqual(completed.status, "completed");
    assert.strictEqual(completed.completion_status, "completed_overdue");
  });

  it("3. Unseen task does not falsely mark absent per user specification", async () => {
    const taskId = "task_sla_unseen_" + Date.now();
    const today = new Date().toISOString().split("T")[0];

    // Seed an initial present attendance for today
    const attId = "att_test_" + Date.now();
    await query(
      `INSERT INTO attendance (id, user_id, company_id, date, status, check_in)
       VALUES ($1, $2, $3, $4, 'present', NOW())`,
      [attId, testEmp.id, testCompany, today]
    );

    // Seed task assigned 20 minutes ago (within 30m reporting interval), never viewed
    await query(
      `INSERT INTO tasks (id, company_id, title, assigned_to, created_by, status, viewed_at, sla_penalty_applied, assigned_at, created_at)
       VALUES ($1, $2, 'Critical Client Bug', $3, $4, 'new', NULL, FALSE, NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '20 minutes')`,
      [taskId, testCompany, testEmp.id, testAdmin.id]
    );

    // Run compliance supervisor check for testCompany
    const checkResult = await checkComplianceNow(null, testCompany);
    assert.strictEqual(checkResult.taskPenalties, 0, "Unviewed task should not mark absent");

    // Verify employee's attendance record remains Present and NOT locked
    const attCheck = await query("SELECT * FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(attCheck.rows[0].status, "present");
    assert.strictEqual(attCheck.rows[0].is_admin_locked, false);
  });

  it("4. Admin can revert penalty -> restores Present status and lifts lock", async () => {
    const today = new Date().toISOString().split("T")[0];
    const attRes = await query("SELECT id FROM attendance WHERE user_id = $1 AND date = $2", [testEmp.id, today]);
    assert.ok(attRes.rows.length > 0, "Attendance record must exist");
    const attId = attRes.rows[0].id;

    // Regular employee cannot revert penalty
    const failRes = await fetch(`${baseUrl}/attendance/${attId}/revert-penalty`, {
      method: "POST",
      headers: { Authorization: `Bearer ${empToken}` }
    });
    assert.strictEqual(failRes.status, 403);

    // Admin reverts penalty
    const revertRes = await fetch(`${baseUrl}/attendance/${attId}/revert-penalty`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ resolutionNotes: "Employee was in external client meeting" })
    });
    assert.strictEqual(revertRes.status, 200);
    const body = await revertRes.json();
    assert.ok(["checked-out", "present"].includes(body.attendance.status));
    assert.strictEqual(body.attendance.is_admin_locked, false);
    assert.strictEqual(body.attendance.penalty_status, null);
  });

  it("5. Scenario 1 (Within 30 minutes): Report Due -> Attendance is NOT marked Absent", async () => {
    const today = new Date().toISOString().split("T")[0];
    const attId = "att_s1_test_" + Date.now();
    const taskId = "task_s1_" + Date.now();

    await query("DELETE FROM tasks WHERE company_id = $1", [testCompany]);
    await query("DELETE FROM hourly_reports WHERE user_id = $1 AND report_date = $2", [testEmp.id, today]);
    await query("DELETE FROM attendance WHERE user_id = $1 AND date = $2", [testEmp.id, today]);
    await query("DELETE FROM notifications WHERE user_id IN ($1, $2)", [testEmp.id, testAdmin.id]);

    // Task assigned 15 minutes ago (< 30 minutes reporting interval)
    await query(
      `INSERT INTO tasks (id, company_id, title, assigned_to, created_by, status, viewed_at, assigned_at, created_at)
       VALUES ($1, $2, 'Sprint Task S1', $3, $4, 'in_progress', NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '15 minutes')`,
      [taskId, testCompany, testEmp.id, testAdmin.id]
    );

    // Employee checked in 15 minutes ago
    await query(
      `INSERT INTO attendance (id, user_id, company_id, date, status, check_in, is_admin_locked)
       VALUES ($1, $2, $3, $4, 'present', NOW() - INTERVAL '15 minutes', FALSE)`,
      [attId, testEmp.id, testCompany, today]
    );

    const check = await checkComplianceNow(null, testCompany);
    assert.strictEqual(check.penaltyCount, 0, "No penalties should be applied within the first 30 minutes");

    // Attendance remains present and not locked
    const attRow = await query("SELECT * FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(attRow.rows[0].status, "present");
    assert.strictEqual(attRow.rows[0].is_admin_locked, false);

    // Task is not overdue and not penalized
    const taskRow = await query("SELECT * FROM tasks WHERE id = $1", [taskId]);
    assert.strictEqual(Boolean(taskRow.rows[0].overdue), false);
    assert.strictEqual(Boolean(taskRow.rows[0].sla_penalty_applied), false);
  });

  it("6. Scenario 2 (30-60 minutes Overdue Period): Status becomes OVERDUE, NOT marked Absent at 30m, report accepted and resets timer", async () => {
    const today = new Date().toISOString().split("T")[0];
    const attId = "att_s2_test_" + Date.now();
    const taskId = "task_s2_" + Date.now();

    await query("DELETE FROM tasks WHERE company_id = $1", [testCompany]);
    await query("DELETE FROM hourly_reports WHERE user_id = $1 AND report_date = $2", [testEmp.id, today]);
    await query("DELETE FROM attendance WHERE user_id = $1 AND date = $2", [testEmp.id, today]);
    await query("DELETE FROM notifications WHERE user_id IN ($1, $2)", [testEmp.id, testAdmin.id]);

    // Task assigned 45 minutes ago (in the 30-60 minute overdue grace period)
    await query(
      `INSERT INTO tasks (id, company_id, title, assigned_to, created_by, status, viewed_at, assigned_at, created_at)
       VALUES ($1, $2, 'Sprint Task S2', $3, $4, 'in_progress', NOW() - INTERVAL '45 minutes', NOW() - INTERVAL '45 minutes', NOW() - INTERVAL '45 minutes')`,
      [taskId, testCompany, testEmp.id, testAdmin.id]
    );

    // Employee checked in 45 minutes ago
    await query(
      `INSERT INTO attendance (id, user_id, company_id, date, status, check_in, is_admin_locked)
       VALUES ($1, $2, $3, $4, 'present', NOW() - INTERVAL '45 minutes', FALSE)`,
      [attId, testEmp.id, testCompany, today]
    );

    const check = await checkComplianceNow(null, testCompany);
    assert.strictEqual(check.penaltyCount, 0, "Must NOT mark absent at the 30-minute mark or during overdue grace period");
    assert.strictEqual(check.remindersCount, 2, "Must send 1 notification to employee and 1 to admin at 30m overdue");

    const empNotifs = await query("SELECT * FROM notifications WHERE user_id = $1", [testEmp.id]);
    const adminNotifs = await query("SELECT * FROM notifications WHERE user_id = $1", [testAdmin.id]);
    assert.strictEqual(empNotifs.rows.length, 1, "Employee must receive exactly 1 overdue notification in this 30m cycle");
    assert.strictEqual(adminNotifs.rows.length, 1, "Admin must receive exactly 1 overdue notification in this 30m cycle");

    // Second supervisor tick in the same 30-60m cycle must NOT spam duplicate notifications
    const checkSecondTick = await checkComplianceNow(null, testCompany);
    assert.strictEqual(checkSecondTick.remindersCount, 0, "Repeat tick in same cycle must not send duplicate reminders");

    // Attendance must NOT be marked Absent
    const attRow = await query("SELECT * FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(attRow.rows[0].status, "present", "Attendance must stay present during 30m overdue grace period");
    assert.strictEqual(attRow.rows[0].is_admin_locked, false, "Attendance must NOT be locked during overdue grace period");

    // Task report status should be marked OVERDUE
    const taskRow = await query("SELECT * FROM tasks WHERE id = $1", [taskId]);
    assert.strictEqual(Boolean(taskRow.rows[0].overdue), true, "Report status must be OVERDUE");
    assert.strictEqual(Boolean(taskRow.rows[0].sla_penalty_applied), false, "SLA penalty must not be applied yet");

    // Employee submits report during this 30-minute overdue period: ACCEPT REPORT and do NOT mark Absent
    const submitRes = await fetch(`${baseUrl}/reports/hourly`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${empToken}` },
      body: JSON.stringify({
        taskId,
        workCompleted: "Completed feature implementation during overdue grace period",
        progressPercentage: 60,
        pendingWork: "Writing unit tests"
      })
    });
    assert.strictEqual(submitRes.status, 201, "Report submitted during overdue grace period must be accepted");

    // Verify attendance is STILL present and NOT absent
    const attAfter = await query("SELECT * FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(attAfter.rows[0].status, "present", "Attendance must NOT be marked absent after submitting report in grace period");
    assert.strictEqual(attAfter.rows[0].is_admin_locked, false);

    // Verify task overdue is cleared and last_reported_at is updated (timer reset for next 30m cycle)
    const taskAfter = await query("SELECT * FROM tasks WHERE id = $1", [taskId]);
    assert.strictEqual(Boolean(taskAfter.rows[0].overdue), false, "Overdue flag must be reset after report submission");
    assert.ok(taskAfter.rows[0].last_reported_at, "last_reported_at must be populated to reset reporting cycle");
  });

  it("7. Scenario 3 (After 60 minutes): Automatically marks ABSENT and locks reporting; idempotent check", async () => {
    const today = new Date().toISOString().split("T")[0];
    const attId = "att_s3_test_" + Date.now();
    const taskId = "task_s3_" + Date.now();

    await query("DELETE FROM tasks WHERE company_id = $1", [testCompany]);
    await query("DELETE FROM hourly_reports WHERE user_id = $1 AND report_date = $2", [testEmp.id, today]);
    await query("DELETE FROM attendance WHERE user_id = $1 AND date = $2", [testEmp.id, today]);
    await query("DELETE FROM notifications WHERE user_id IN ($1, $2)", [testEmp.id, testAdmin.id]);

    // Task assigned 65 minutes ago (exceeding total 60-minute deadline)
    await query(
      `INSERT INTO tasks (id, company_id, title, assigned_to, created_by, status, viewed_at, assigned_at, created_at)
       VALUES ($1, $2, 'Sprint Task S3', $3, $4, 'in_progress', NOW() - INTERVAL '65 minutes', NOW() - INTERVAL '65 minutes', NOW() - INTERVAL '65 minutes')`,
      [taskId, testCompany, testEmp.id, testAdmin.id]
    );

    // Checked in 65 minutes ago with no report submitted
    await query(
      `INSERT INTO attendance (id, user_id, company_id, date, status, check_in, is_admin_locked)
       VALUES ($1, $2, $3, $4, 'present', NOW() - INTERVAL '65 minutes', FALSE)`,
      [attId, testEmp.id, testCompany, today]
    );

    // Run compliance check: must automatically mark Absent
    const check = await checkComplianceNow(null, testCompany);
    assert.strictEqual(check.penaltyCount, 1, "Must trigger absent penalty after total 60 minutes");

    // Verify attendance is marked Absent, locked, and auto-checked out
    const attRow = await query("SELECT * FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(attRow.rows[0].status, "absent");
    assert.strictEqual(attRow.rows[0].penalty_status, "missed_hourly_report_penalty");
    assert.strictEqual(attRow.rows[0].is_admin_locked, true);
    assert.strictEqual(attRow.rows[0].auto_checked_out, true);

    // Verify task has SLA penalty applied
    const taskRow = await query("SELECT * FROM tasks WHERE id = $1", [taskId]);
    assert.strictEqual(Boolean(taskRow.rows[0].sla_penalty_applied), true);

    // Verify subsequent check does NOT duplicate penalty or attendance entries
    const checkAgain = await checkComplianceNow(null, testCompany);
    assert.strictEqual(checkAgain.penaltyCount, 0, "Subsequent check must be idempotent and not duplicate penalties");
    const attCount = await query("SELECT COUNT(*)::int as count FROM attendance WHERE user_id = $1 AND date = $2", [testEmp.id, today]);
    assert.strictEqual(attCount.rows[0].count, 1, "Attendance must have exactly 1 record (no duplicate entries)");

    // Locked employee cannot submit without admin resolution
    const submitFail = await fetch(`${baseUrl}/reports/hourly`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${empToken}` },
      body: JSON.stringify({
        taskId,
        workCompleted: "Attempting late report after lock",
        progressPercentage: 50,
        pendingWork: "None"
      })
    });
    assert.strictEqual(submitFail.status, 403, "Locked employee must be blocked from reporting");
  });

  it("8. Scenario 4: Subsequent reporting cycles enforce the exact same 30m / 30m / 60m logic", async () => {
    const today = new Date().toISOString().split("T")[0];
    const attId = "att_subsequent_" + Date.now();
    const taskId = "task_subsequent_" + Date.now();

    await query("DELETE FROM tasks WHERE company_id = $1", [testCompany]);
    await query("DELETE FROM hourly_reports WHERE user_id = $1 AND report_date = $2", [testEmp.id, today]);
    await query("DELETE FROM attendance WHERE user_id = $1 AND date = $2", [testEmp.id, today]);
    await query("DELETE FROM notifications WHERE user_id IN ($1, $2)", [testEmp.id, testAdmin.id]);

    // Seed notifications from Cycle 1 (80 minutes ago) to prove Cycle 2 notifies again after report reset
    await query(
      `INSERT INTO notifications (id, user_id, title, message, type, read, link, created_at)
       VALUES
         ($1, $3, 'Task Progress Report Overdue: Multi-Cycle Task', 'Cycle 1 overdue', 'warning', FALSE, '/task-management', NOW() - INTERVAL '80 minutes'),
         ($2, $4, 'Report Overdue (30m): Emp S1 - Multi-Cycle Task', 'Cycle 1 admin overdue', 'warning', FALSE, '/task-management', NOW() - INTERVAL '80 minutes')`,
      ["notif_c1_emp_" + Date.now(), "notif_c1_adm_" + Date.now(), testEmp.id, testAdmin.id]
    );

    // Initial check in 2 hours ago
    await query(
      `INSERT INTO attendance (id, user_id, company_id, date, status, check_in, is_admin_locked)
       VALUES ($1, $2, $3, $4, 'present', NOW() - INTERVAL '2 hours', FALSE)`,
      [attId, testEmp.id, testCompany, today]
    );

    // Task created 2 hours ago, but report submitted 20 minutes ago (Cycle 2, Period 1)
    await query(
      `INSERT INTO tasks (id, company_id, title, assigned_to, created_by, status, viewed_at, assigned_at, last_reported_at, created_at)
       VALUES ($1, $2, 'Multi-Cycle Task', $3, $4, 'in_progress', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '2 hours')`,
      [taskId, testCompany, testEmp.id, testAdmin.id]
    );

    await query(
      `INSERT INTO hourly_reports (id, company_id, user_id, task_id, report_hour, report_date, summary, work_completed, created_at)
       VALUES ($1, $2, $3, $4, 1, $5, 'Cycle 1 done', 'Cycle 1 work', NOW() - INTERVAL '20 minutes')`,
      ["hr_prev_" + Date.now(), testCompany, testEmp.id, taskId, today]
    );

    // 20 minutes since last report -> within 30m of Cycle 2 -> Not overdue, Not absent
    const check1 = await checkComplianceNow(null, testCompany);
    assert.strictEqual(check1.penaltyCount, 0);
    const att1 = await query("SELECT status FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(att1.rows[0].status, "present");

    // Advance last report to 40 minutes ago (Cycle 2, Period 2: Overdue grace period)
    await query("UPDATE tasks SET last_reported_at = NOW() - INTERVAL '40 minutes', overdue = FALSE WHERE id = $1", [taskId]);
    await query("UPDATE hourly_reports SET created_at = NOW() - INTERVAL '40 minutes' WHERE task_id = $1", [taskId]);

    const check2 = await checkComplianceNow(null, testCompany);
    assert.strictEqual(check2.penaltyCount, 0, "Still in grace period of Cycle 2, must NOT mark absent");
    assert.strictEqual(check2.remindersCount, 2, "Cycle 2 at 40m must notify both employee and admin again");
    const task2 = await query("SELECT overdue FROM tasks WHERE id = $1", [taskId]);
    assert.strictEqual(Boolean(task2.rows[0].overdue), true, "Cycle 2 must be marked OVERDUE at 40m");
    const att2 = await query("SELECT status FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(att2.rows[0].status, "present", "Cycle 2 attendance must stay present during overdue grace");

    // Advance last report to 65 minutes ago (Cycle 2, Period 3: Exceeded 60m)
    await query("UPDATE tasks SET last_reported_at = NOW() - INTERVAL '65 minutes' WHERE id = $1", [taskId]);
    await query("UPDATE hourly_reports SET created_at = NOW() - INTERVAL '65 minutes' WHERE task_id = $1", [taskId]);

    const check3 = await checkComplianceNow(null, testCompany);
    assert.strictEqual(check3.penaltyCount, 1, "Cycle 2 after 60m must mark absent");
    const att3 = await query("SELECT status, is_admin_locked FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(att3.rows[0].status, "absent");
    assert.strictEqual(att3.rows[0].is_admin_locked, true);
  });

  it("9. Employee without any active tasks -> is NOT penalized and remains Present without notifications", async () => {
    const today = new Date().toISOString().split("T")[0];
    const attId = "att_no_task_test_" + Date.now();

    // Ensure NO active tasks exist for this employee
    await query("DELETE FROM tasks WHERE company_id = $1", [testCompany]);
    await query("DELETE FROM hourly_reports WHERE user_id = $1 AND report_date = $2", [testEmp.id, today]);
    await query("DELETE FROM attendance WHERE user_id = $1 AND date = $2", [testEmp.id, today]);
    await query("DELETE FROM notifications WHERE user_id = $1", [testEmp.id]);

    // Check in 2 hours ago with NO tasks assigned
    await query(
      `INSERT INTO attendance (id, user_id, company_id, date, status, check_in, is_admin_locked)
       VALUES ($1, $2, $3, $4, 'present', NOW() - INTERVAL '2 hours', FALSE)`,
      [attId, testEmp.id, testCompany, today]
    );

    // Run compliance check
    const reportCheck = await checkComplianceNow(null, testCompany);
    assert.strictEqual(reportCheck.penaltyCount, 0, "Must NOT penalize employee without active tasks");

    // Verify attendance is STILL present and NOT locked
    const attRow = await query("SELECT * FROM attendance WHERE id = $1", [attId]);
    assert.strictEqual(attRow.rows[0].status, "present");
    assert.strictEqual(attRow.rows[0].is_admin_locked, false);
    assert.strictEqual(attRow.rows[0].penalty_status, null);

    // Verify NO notifications were sent to employee
    const notifs = await query("SELECT * FROM notifications WHERE user_id = $1", [testEmp.id]);
    assert.strictEqual(notifs.rows.length, 0, "No notifications should be sent to an employee without tasks");
  });
});
