package booking

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type geometry struct {
	X        int `json:"x"`
	Y        int `json:"y"`
	Width    int `json:"width"`
	Height   int `json:"height"`
	Rotation int `json:"rotation"`
}

func (g geometry) valid() bool {
	return g.X >= 0 && g.X <= 1000 && g.Y >= 0 && g.Y <= 1000 && g.Width > 0 && g.Width <= 1000 && g.Height > 0 && g.Height <= 1000 && g.Rotation >= 0 && g.Rotation < 360
}

type seatPlacement struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Row     string `json:"row"`
	Comment string `json:"comment,omitempty"`
	geometry
}
type layoutElement struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Label string `json:"label"`
	geometry
}
type layout struct {
	Version   int64           `json:"version"`
	Width     int             `json:"width"`
	Height    int             `json:"height"`
	Resources []seatPlacement `json:"resources"`
	Elements  []layoutElement `json:"elements"`
}
type layoutDraft struct {
	Revision int64  `json:"revision"`
	Plan     layout `json:"plan"`
}
type layoutPatch struct {
	PublishOn string `json:"publish_on" validate:"max=16"`
	Template  *struct {
		DepartmentID string `json:"department_id" validate:"required,max=80"`
		Version      int64  `json:"version" validate:"min=1"`
	} `json:"template"`
	Remove    []string        `json:"remove_new_ids"`
	Version   int64           `json:"version" validate:"min=1"`
	Revision  *int64          `json:"revision" validate:"required,min=0"`
	Resources []seatPlacement `json:"resources"`
	Elements  []layoutElement `json:"elements"`
}

func loadLayout(ctx context.Context, tx pgx.Tx, d Department, admin bool) (layout, *layoutDraft, error) {
	plan := layout{Version: d.SchemeVersion, Width: 1000, Height: 1000, Elements: []layoutElement{}}
	var draft *layoutDraft
	err := tx.QueryRow(ctx, `SELECT elements,CASE WHEN $2 THEN draft END FROM department_layouts WHERE department_id=$1`, d.ID, admin).Scan(&plan.Elements, &draft)
	if err != nil && err != pgx.ErrNoRows {
		return plan, nil, err
	}
	rows, err := tx.Query(ctx, "SELECT id,label,row_label,x,y,width,height,rotation,CASE WHEN $2 THEN seat_comment ELSE '' END FROM resources WHERE department_id=$1 AND active ORDER BY length(label),label", d.ID, admin)
	if err != nil {
		return plan, nil, err
	}
	plan.Resources, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (seatPlacement, error) {
		var a seatPlacement
		err := row.Scan(&a.ID, &a.Label, &a.Row, &a.X, &a.Y, &a.Width, &a.Height, &a.Rotation, &a.Comment)
		return a, err
	})
	return plan, draft, err
}

func (s *Service) resourceList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	d, err := department(ctx, tx, chi.URLParam(r, "departmentID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	admin := platform.CurrentAdmin(ctx).ID != ""
	plan, draft, err := loadLayout(ctx, tx, d, admin)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if err = tx.Commit(ctx); err != nil {
		platform.Fail(w, err)
		return
	}
	if admin {
		platform.JSON(w, 200, map[string]any{"published": plan, "draft": draft, "publish_at": d.PublishAt})
		return
	}
	platform.JSON(w, 200, plan)
}

func (plan *layout) apply(in layoutPatch, mode string, published []seatPlacement) error {
	if len(in.Remove) == 0 && len(in.Resources) == 0 && in.Elements == nil {
		return platform.Bad("Нет изменений схемы")
	}
	if len(in.Resources) > 500 || len(in.Elements) > 200 {
		return platform.Bad("Превышено число объектов схемы")
	}
	if in.Elements != nil {
		seen := map[string]bool{}
		for _, e := range in.Elements {
			if !e.valid() || seen[e.ID] || !platform.SafeText(e.ID, 1, 80, false) || strings.TrimSpace(e.ID) == "" || !platform.SafeText(e.Label, 0, 80, false) {
				return platform.Bad("Некорректный объект схемы или повтор ID")
			}
			switch e.Kind {
			case "wall", "window", "door", "washing_entrance", "entrance", "exit", "plunge_pool", "pool", "shower", "bench", "column", "stairs", "label", "other", "emergency_exit", "passage", "steam_room", "restroom", "changing_room", "mirror", "furniture", "locker", "hanger", "technical", "rectangle":
			default:
				return platform.Bad("Неизвестный тип объекта схемы")
			}
			seen[e.ID] = true
		}
		plan.Elements = in.Elements
	}
	if len(in.Remove) > 0 {
		remove := map[string]bool{}
		for _, id := range in.Remove {
			remove[id] = true
		}
		for _, a := range published {
			if remove[a.ID] {
				return platform.Bad("Нельзя удалить опубликованное место через черновик")
			}
		}
		count := len(plan.Resources)
		plan.Resources = slices.DeleteFunc(plan.Resources, func(a seatPlacement) bool { return remove[a.ID] })
		if count-len(plan.Resources) != len(in.Remove) {
			return platform.Bad("Повтор или неизвестное место черновика")
		}
	}
	index := map[string]int{}
	labels := map[string]bool{}
	for i, a := range plan.Resources {
		index[a.ID] = i
		labels[a.Label] = true
	}
	seen := map[string]bool{}
	for _, a := range in.Resources {
		a.Row = strings.TrimSpace(a.Row)
		a.Comment = strings.TrimSpace(a.Comment)
		if !platform.SafeText(a.Comment, 0, 200, false) {
			return platform.Bad("Комментарий к месту должен быть в одну строку до 200 символов")
		}
		if !a.valid() || !platform.SafeText(a.Row, 0, 32, false) {
			return platform.Bad("Некорректное положение места или ряд")
		}
		if a.ID == "" {
			a.Label = strings.TrimSpace(a.Label)
			if !platform.SafeText(a.Label, 1, 80, false) || labels[a.Label] {
				return platform.Bad("Некорректная или повторная метка места")
			}
			if len(plan.Resources) >= 500 || mode == "sauna" && len(plan.Resources) > 0 {
				return platform.Conflict("resource_limit", "Достигнут лимит мест")
			}
			a.ID = uuid.NewString()
			labels[a.Label] = true
			plan.Resources = append(plan.Resources, a)
			continue
		}
		i, ok := index[a.ID]
		if !ok || seen[a.ID] || a.Label != "" && a.Label != plan.Resources[i].Label {
			return platform.Bad("Место отсутствует, повторяется или изменена его метка")
		}
		seen[a.ID] = true
		a.Label = plan.Resources[i].Label
		plan.Resources[i] = a
	}
	return nil
}

func (s *Service) editLayout(w http.ResponseWriter, r *http.Request) { s.changeLayout(w, r, "draft") }
func (s *Service) publishLayout(w http.ResponseWriter, r *http.Request) {
	s.changeLayout(w, r, "publish")
}
func (s *Service) discardLayout(w http.ResponseWriter, r *http.Request) {
	s.changeLayout(w, r, "discard")
}

func (s *Service) changeLayout(w http.ResponseWriter, r *http.Request, action string) {
	var in layoutPatch
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if in.PublishOn != "" && action != "publish" {
		platform.Fail(w, platform.Bad("Дата задаётся только при публикации"))
		return
	}
	if action != "draft" && (in.Template != nil || in.Remove != nil || in.Resources != nil || in.Elements != nil || *in.Revision == 0) {
		platform.Fail(w, platform.Bad("Укажите версию схемы и ревизию сохранённого черновика"))
		return
	}
	ctx := r.Context()
	actor := platform.CurrentAdmin(ctx)
	if in.Template != nil {
		if *in.Revision != 0 || in.Remove != nil || in.Resources != nil || in.Elements != nil {
			platform.Fail(w, platform.Bad("Для загрузки шаблона нужен пустой черновик"))
			return
		}
		if err := checkDepartmentBath(ctx, s.DB, in.Template.DepartmentID); err != nil {
			platform.Fail(w, err)
			return
		}
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, err := platform.LoadOperation(r, tx, "admin:"+actor.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	d, err := department(ctx, tx, chi.URLParam(r, "departmentID"), true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	published, draft, err := loadLayout(ctx, tx, d, true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var revision int64
	if draft != nil {
		revision = draft.Revision
	}
	stale := draft != nil && draft.Plan.Version != published.Version
	if revision != *in.Revision || in.Version != published.Version || (action != "draft" && draft == nil) || (action != "discard" && stale) {
		platform.Fail(w, platform.Conflict("version_conflict", "Изменилась схема или её черновик. Обновите данные"))
		return
	}
	if d.PublishAt != nil && action == "draft" {
		platform.Fail(w, platform.Conflict("layout_scheduled", "Снимите отложенную публикацию перед редактированием"))
		return
	}
	var at time.Time
	var before, after any
	version := published.Version
	switch action {
	case "draft":
		if in.Template != nil {
			sourceID, v := in.Template.DepartmentID, in.Template.Version
			var source layout
			if sourceID == d.ID {
				source, err = savedLayout(ctx, tx, d.ID, v)
			} else {
				// NOWAIT avoids circular waits between reciprocal copy requests.
				var locked string
				err = tx.QueryRow(ctx, "SELECT id FROM departments WHERE id=$1 FOR SHARE NOWAIT", sourceID).Scan(&locked)
				if err == pgx.ErrNoRows {
					err = platform.Err(404, "not_found", "Отделение не найдено")
				}
				if err == nil {
					var src Department
					src, err = department(ctx, tx, sourceID, false)
					if err == nil && (src.Mode != d.Mode || src.SchemeVersion != v) {
						err = platform.Conflict("version_conflict", "Изменилась схема источника или не совпадает тип помещения")
					}
					if err == nil {
						source, _, err = loadLayout(ctx, tx, src, false)
					}
				}
			}
			if err != nil {
				platform.Fail(w, err)
				return
			}
			in = templatePatch(published, source, sourceID != d.ID)
		}
		next := layoutDraft{Plan: published}
		if draft != nil {
			next.Plan = draft.Plan
		}
		next.Plan.Resources = slices.Clone(next.Plan.Resources)
		if err = next.Plan.apply(in, d.Mode, published.Resources); err != nil {
			platform.Fail(w, err)
			return
		}
		err = tx.QueryRow(ctx, "SELECT nextval('layout_revision')").Scan(&next.Revision)
		if err == nil {
			_, err = tx.Exec(ctx, `INSERT INTO department_layouts(department_id,draft) VALUES($1,$2) ON CONFLICT(department_id) DO UPDATE SET draft=excluded.draft`, d.ID, next)
		}
		before, after = revision, next.Revision
		revision = next.Revision
	case "discard":
		_, err = tx.Exec(ctx, "UPDATE department_layouts SET draft=NULL WHERE department_id=$1", d.ID)
		before = revision
		revision = 0
	case "publish":
		if in.PublishOn != "" {
			at, err = schedulePlan(ctx, tx, d, published, draft, in.PublishOn)
			if err == nil {
				before, after = d.PublishAt, at
				revision = draft.Revision
				action = "schedule"
			}
			op.AfterCommit = func() { s.invalidate(ctx, d.ID) }
			break
		}
		if err = archiveLayout(ctx, tx, d, published); err == nil {
			err = commitLayout(ctx, tx, d, published, draft.Plan)
		}
		version++
		before, after = published.Version, version
		revision = 0
		op.AfterCommit = func() { s.invalidate(ctx, d.ID) }
	}
	if err == nil && d.PublishAt != nil && (action == "discard" || action == "publish") {
		_, err = tx.Exec(ctx, "DELETE FROM scheduled_layouts WHERE department_id=$1", d.ID)
		op.AfterCommit = func() { s.invalidate(ctx, d.ID) }
	}
	if err == nil {
		err = audit(ctx, tx, actor, "layout."+action, d.ID, before, after)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	out := map[string]any{"version": version, "revision": revision}
	if !at.IsZero() {
		out["publish_at"] = at
	}
	op.Commit(w, r, 200, out)
}

func commitLayout(ctx context.Context, tx pgx.Tx, d Department, current, next layout) error {
	if len(next.Resources) > 500 || d.Mode == "sauna" && len(next.Resources) > 1 {
		return platform.Conflict("resource_limit", "Достигнут лимит мест")
	}
	if err := expireDepartment(ctx, tx, d.ID); err != nil {
		return err
	}
	old := map[string]seatPlacement{}
	for _, a := range current.Resources {
		old[a.ID] = a
	}
	changed := []string{}
	for _, a := range next.Resources {
		if b, ok := old[a.ID]; ok && a != b {
			changed = append(changed, a.ID)
		}
	}
	var conflict bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM allocations WHERE resource_id=ANY($1) AND active AND upper(span)>clock_timestamp())
 OR EXISTS(SELECT 1 FROM cashier_picks WHERE department_id=$2 AND resource_ids && $1 AND expires_at>clock_timestamp())
 OR EXISTS(SELECT 1 FROM resource_blocks WHERE department_id=$2 AND active AND resource_ids && $1 AND ends_at>clock_timestamp())`, changed, d.ID).Scan(&conflict)
	if err != nil {
		return err
	}
	if conflict {
		return platform.Conflict("existing_order_conflict", "Изменяемые места заняты, удерживаются или заблокированы")
	}
	for _, a := range next.Resources {
		if old[a.ID] == a {
			continue
		}
		if _, exists := old[a.ID]; exists {
			_, err = tx.Exec(ctx, `UPDATE resources SET x=$3,y=$4,width=$5,height=$6,rotation=$7,row_label=$8,seat_comment=$9,version=version+1 WHERE id=$1 AND department_id=$2`, a.ID, d.ID, a.X, a.Y, a.Width, a.Height, a.Rotation, a.Row, a.Comment)
		} else {
			tag, e := tx.Exec(ctx, `INSERT INTO resources(id,department_id,x,y,width,height,rotation,row_label,label,seat_comment) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`, a.ID, d.ID, a.X, a.Y, a.Width, a.Height, a.Rotation, a.Row, a.Label, a.Comment)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				return platform.Conflict("label_exists", "Метка места уже используется")
			}
		}
		if err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, "UPDATE department_layouts SET draft=NULL,elements=$2 WHERE department_id=$1", d.ID, next.Elements)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "UPDATE departments SET scheme_version=scheme_version+1 WHERE id=$1", d.ID)
	return err
}
