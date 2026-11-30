-- OPTIONAL but recommended: a database user for the web server with only the rights it needs.
-- It can READ everything and run the stored procedures, but it can NOT write to Results,
-- Re_Exam_Registrations, Result_Corrections or Audit_Logs directly. That is what makes the
-- Admin / Super Admin rules impossible to bypass from the web app.
--
-- 1) Change the password below.   2) Run this file as root.   3) Put the same user + password in .env
CREATE USER IF NOT EXISTS 'iert_app'@'localhost' IDENTIFIED BY 'change_this_password';

GRANT SELECT  ON student_result_management.* TO 'iert_app'@'localhost';
GRANT EXECUTE ON student_result_management.* TO 'iert_app'@'localhost';

GRANT INSERT, UPDATE, DELETE ON student_result_management.Students   TO 'iert_app'@'localhost';
GRANT INSERT, UPDATE, DELETE ON student_result_management.Subjects   TO 'iert_app'@'localhost';
GRANT INSERT, UPDATE, DELETE ON student_result_management.Department TO 'iert_app'@'localhost';
GRANT INSERT                 ON student_result_management.Courses    TO 'iert_app'@'localhost';
GRANT UPDATE                 ON student_result_management.Admin      TO 'iert_app'@'localhost';

FLUSH PRIVILEGES;
