DELETE FROM walkin_policy WHERE department_id='b1-male-floor-1' AND version=1
 AND enabled AND capacity=40 AND duration_minutes=120 AND unit_kopecks=60000 AND child_kopecks=60000
 AND overtime_minutes=60 AND overtime_kopecks=27000 AND child_overtime_kopecks=30000;
ALTER TABLE walkin_policy DROP COLUMN child_overtime_kopecks;
