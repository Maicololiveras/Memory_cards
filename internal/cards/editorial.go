package cards

import "errors"

// Empty status on update preserves the previously stored status.
func applyEditorialPolicy(card *Card, origin string, isCreate bool) error {
	if card.Status != "" && card.Status != "published" && card.Status != "draft" {
		return errors.New("unknown status")
	}
	switch origin {
	case "", "approved":
	case "local_correction":
		if card.Project == "" {
			return errors.New("local correction requires project")
		}
	case "inferred":
	default:
		return errors.New("unknown origin")
	}
	if origin == "inferred" || (origin == "local_correction" && isCreate) {
		if card.Status == "published" {
			return errors.New("learning must start as draft")
		}
		card.Status = "draft"
	} else if isCreate && card.Status == "" {
		card.Status = "published"
	}
	return nil
}
func (c Card) EditorialState() string {
	if c.Status == "draft" {
		return "draft"
	}
	if c.VerifiedVersion < c.Version {
		return "needs_review"
	}
	return "verified"
}
func (c *Card) updateReviewState() {
	c.State = c.EditorialState()
	c.NeedsReview = c.State == "needs_review"
}
