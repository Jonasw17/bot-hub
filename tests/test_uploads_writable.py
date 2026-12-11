"""The hub says clearly when it can't store attached files."""
from hub.uploads import Uploads


def test_check_writable(tmp_path):
    assert Uploads(tmp_path / 'uploads', 1024, 3).check_writable() is None
    blocker = tmp_path / 'not-a-folder'
    blocker.write_text('x')
    problem = Uploads(blocker, 1024, 3).check_writable()
    assert problem and 'not-a-folder' in problem
