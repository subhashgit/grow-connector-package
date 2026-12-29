from flask import Flask
from growaimaster_connector import register_growaimaster

app = Flask(__name__)
register_growaimaster(app)
