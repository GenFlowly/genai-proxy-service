from typing import Any, Dict, Optional

from pydantic import BaseModel, ConfigDict


class PartModel(BaseModel):
    """One version of a part: a named piece of prompt text placed in
    instructions. part_id is the Parts row's partId ("PRT-<uuid>")."""
    part_id: str = ''
    version: int = 1
    name: Optional[str] = None
    text: str = ''
    created_at: str = ''

    model_config = ConfigDict(populate_by_name=True)

    def to_dict(self) -> Dict[str, Any]:
        return self.model_dump(by_alias=True, exclude_none=True)

    @staticmethod
    def from_dict(data: Dict[str, Any]) -> 'PartModel':
        """Create PartModel from dictionary (snake_case or camelCase keys)."""
        return PartModel(
            part_id=data.get('part_id') or data.get('partId') or '',
            version=int(data.get('version') or 1),
            name=data.get('name'),
            text=data.get('text') or '',
            created_at=data.get('created_at') or data.get('createdAt') or '',
        )
