ALTER TABLE walkin_policy ADD COLUMN child_overtime_kopecks integer
 CHECK (child_overtime_kopecks BETWEEN 0 AND 100000000 AND child_kopecks IS NOT NULL OR child_overtime_kopecks IS NULL);

-- Only the demo bath has this sibling department. Leave custom policies alone.
INSERT INTO departments(id,bath_id,bath_name,bath_address,name,mode,base_guests,max_guests,schedule,tariffs,online_sales_enabled,sales_pause_reason)
 SELECT 'b1-male-floor-1',bath_id,bath_name,bath_address,'Мужское отделение первого этажа','info',1,40,'{}','{}',false,'Только касса'
 FROM departments WHERE id='b1-male-general' AND bath_id=1
 ON CONFLICT(id) DO NOTHING;
INSERT INTO walkin_policy(department_id,enabled,capacity,duration_minutes,unit_kopecks,child_kopecks,overtime_minutes,overtime_kopecks,child_overtime_kopecks)
 SELECT id,true,40,120,60000,60000,60,27000,30000 FROM departments
 WHERE id='b1-male-floor-1' AND bath_id=1 AND mode='info'
 ON CONFLICT(department_id) DO NOTHING;
