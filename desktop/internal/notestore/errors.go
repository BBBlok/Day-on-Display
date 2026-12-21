package notestore

const emptyDocument = `{"version":1,"revision":0,"notes":[]}`

type Failure struct {
	Status int
	Code   string
}

func (failure *Failure) Error() string { return failure.Code }

var (
	ErrInvalidJSON     = &Failure{400, "invalid_json"}
	ErrInvalidDocument = &Failure{400, "invalid_document"}
	ErrConflict        = &Failure{409, "conflict"}
	ErrExhausted       = &Failure{409, "revision_exhausted"}
	ErrTooLarge        = &Failure{413, "body_too_large"}
	ErrRead            = &Failure{500, "storage_read_error"}
	ErrCorrupt         = &Failure{500, "storage_corrupt"}
	ErrWrite           = &Failure{500, "storage_error"}
	ErrClosed          = &Failure{503, "tasks_unavailable"}
	ErrInUse           = &Failure{503, "DATA_DIR_IN_USE"}
)
