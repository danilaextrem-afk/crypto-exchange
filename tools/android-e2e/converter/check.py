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
        if actual == expected or (expected == "" and actual == "0" and field.get("hint") == "0"):
            print(f"Native converter amount matched {expected!r}")
            break
    time.sleep(0.3)
else:
    raise AssertionError(f"Expected {expected!r}, observed {field.attrib if field is not None else 'no focused input'}")
