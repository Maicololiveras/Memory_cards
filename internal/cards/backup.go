package cards

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"modernc.org/sqlite"
)

type BackupInput struct {
	Path string `json:"path"`
}

// Backup reserves a new destination so an existing backup or active store is never overwritten.
func (s *Store) Backup(ctx context.Context, in BackupInput) (BackupInput, error) {
	path, err := filepath.Abs(in.Path)
	if err != nil {
		return in, err
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return in, err
	}
	defer conn.Close()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return in, err
	}
	if err = f.Close(); err != nil {
		os.Remove(path)
		return in, err
	}
	err = conn.Raw(func(raw any) error {
		backup, err := raw.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		}).NewBackup(path)
		if err != nil {
			return err
		}
		for more := true; more && err == nil; {
			if err = ctx.Err(); err != nil {
				break
			}
			more, err = backup.Step(128)
		}
		return errors.Join(err, backup.Finish())
	})
	if err != nil {
		os.Remove(path)
		return in, err
	}
	return BackupInput{path}, nil
}
