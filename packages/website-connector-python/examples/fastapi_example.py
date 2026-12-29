from fastapi import FastAPI
from growaimaster_connector import register_growaimaster

app = FastAPI(title="GrowAImaster FastAPI Example")
register_growaimaster(app)
