"""Read the focused native EditText after an Android keyboard or clipboard action."""
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

expected = sys.argv[1]
for attempt in range(5):
    subprocess.run(["adb", "shell", "uiautomator", "dump", "/sdcard/amount.xml"], check=True)
    root = ET.fromstring(subprocess.check_output(["adb", "exec-out", "cat", "/sdcard/amount.xml"]))
    field = root.find(".//node[@class='android.widget.EditText'][@focused='true']")
    if field is not None:
        actual = field.get("text")
        if expected == "" and actual in ("", "0"):
            labels = [node.get("content-desc", "") for node in root.iter("node")]
            assert not any(label.startswith("Результат:") for label in labels), labels
            # UIAutomator exposes the placeholder as text. Inserting before a
            # literal zero would yield 70, while an empty field yields 7.
            subprocess.run(["adb", "shell", "input", "keyevent", "KEYCODE_MOVE_HOME"], check=True)
            subprocess.run(["adb", "shell", "input", "text", "7"], check=True)
            expected = "7"
            continue
        if actual == expected:
            print(f"Native converter amount matched {expected!r}")
            break
    time.sleep(0.3)
else:
    raise AssertionError(f"Expected {expected!r}, observed {field.attrib if field is not None else 'no focused input'}")
